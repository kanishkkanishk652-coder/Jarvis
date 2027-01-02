/**
 * Stage M3 — Individual Account Lifecycle Orchestrator
 *
 * Provides idempotent, resumable, owner-scoped server cleanup for account deletion
 * without modifying shared platform infrastructure, shared vaults, shared telemetry,
 * or legacy unscoped SQLite records while JARVIS_LEGACY_OWNER_ID is unset.
 */

export type AccountCleanupStepStatus = 'completed' | 'skipped' | 'failed';

export interface AccountCleanupStepResult {
  step: string;
  status: AccountCleanupStepStatus;
  detail?: string;
}

export interface AccountDeletionReport {
  ok: boolean;
  ownerId: string;
  partial: boolean;
  failedSteps: string[];
  steps: AccountCleanupStepResult[];
  auditRetentionDays: number;
}

export interface AccountDeletionDependencies {
  purgeSupervisorTasks: (ownerId: string) => unknown | Promise<unknown>;
  purgeControlPlane: (ownerId: string, opts: { retentionDays: number }) => unknown | Promise<unknown>;
  purgeSocialOAuth: (ownerId: string) => unknown | Promise<unknown>;
  purgePushTokens: (ownerId: string) => unknown | Promise<unknown>;
  purgeByokVault: (ownerId: string) => unknown | Promise<unknown>;
  purgePublishing: (ownerId: string) => unknown | Promise<unknown>;
  purgeHands: (ownerId: string) => { status?: string } | unknown | Promise<{ status?: string } | unknown>;
  purgeAdminOps: (ownerId: string, opts: { retentionDays: number }) => unknown | Promise<unknown>;
  purgeBrowserCdp: (ownerId: string) => unknown | Promise<unknown>;
  purgePerception: (ownerId: string) => unknown | Promise<unknown>;
  purgeAiState: (ownerId: string) => unknown | Promise<unknown>;
  purgeStudioJobs: (ownerId: string) => { failed?: number } | unknown | Promise<{ failed?: number } | unknown>;
  purgeMediaJobs?: (ownerId: string) => { failed?: number } | unknown | Promise<{ failed?: number } | unknown>;
  purgeUnifiedHands?: (ownerId: string) => unknown | Promise<unknown>;
  purgeMultiCredentials?: (ownerId: string) => unknown | Promise<unknown>;
  purgeCommData?: (ownerId: string) => unknown | Promise<unknown>;
  clearAiResultCache?: (ownerId: string) => void;
  revokeSessions?: (ownerId: string) => unknown | Promise<unknown>;
  evictTokenCaches: (ownerId: string) => void;
}

export function getConfiguredAuditRetentionDays(): number {
  const raw = Number(process.env.JARVIS_AUDIT_RETENTION_DAYS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 3650) {
    return Math.floor(raw);
  }
  return 90;
}

export async function runOwnerAccountDeletionCleanup(
  verifiedOwnerId: string,
  deps: AccountDeletionDependencies,
  opts?: { retentionDays?: number }
): Promise<AccountDeletionReport> {
  const ownerId = typeof verifiedOwnerId === 'string' ? verifiedOwnerId.trim() : '';
  if (!ownerId.startsWith('fb:') || ownerId.length <= 3) {
    throw new Error('Verified Firebase ownerId (fb:<uid>) is required for account deletion cleanup.');
  }
  const retentionDays =
    typeof opts?.retentionDays === 'number' && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 0
      ? Math.floor(opts.retentionDays)
      : getConfiguredAuditRetentionDays();

  const steps: AccountCleanupStepResult[] = [];
  const failedSteps: string[] = [];

  const runStep = async (step: string, fn: () => unknown | Promise<unknown>) => {
    try {
      const result = await fn();
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        typeof (result as { status?: unknown }).status === 'string' &&
        String((result as { status: string }).status).startsWith('skipped_')
      ) {
        steps.push({
          step,
          status: 'skipped',
          detail: String((result as { status: string }).status),
        });
        return;
      }
      if (
        result &&
        typeof result === 'object' &&
        'failed' in result &&
        Number((result as { failed?: unknown }).failed || 0) > 0
      ) {
        const failCount = Number((result as { failed?: unknown }).failed || 0);
        failedSteps.push(step);
        steps.push({
          step,
          status: 'failed',
          detail: `${failCount} item(s) could not be removed`,
        });
        return;
      }
      steps.push({ step, status: 'completed' });
    } catch {
      failedSteps.push(step);
      steps.push({ step, status: 'failed', detail: 'Cleanup step failed; retry safe.' });
    }
  };

  // Ordered cleanup: cancel live work and revoke external access before purging data & caches.
  await runStep('supervisor_tasks', () => deps.purgeSupervisorTasks(ownerId));
  await runStep('control_plane_devices_tasks_audit', () =>
    deps.purgeControlPlane(ownerId, { retentionDays })
  );
  await runStep('social_oauth_credentials', () => deps.purgeSocialOAuth(ownerId));
  await runStep('fcm_push_registrations', () => deps.purgePushTokens(ownerId));
  await runStep('byok_account_vault', () => deps.purgeByokVault(ownerId));
  await runStep('publishing_data', () => deps.purgePublishing(ownerId));
  await runStep('hands_skills_history', () => deps.purgeHands(ownerId));
  await runStep('admin_approvals_audit', () => deps.purgeAdminOps(ownerId, { retentionDays }));
  await runStep('browser_cdp_session', () => deps.purgeBrowserCdp(ownerId));
  await runStep('perception_state', () => deps.purgePerception(ownerId));
  await runStep('ai_owner_telemetry', () => deps.purgeAiState(ownerId));
  await runStep('studio_temp_jobs', () => deps.purgeStudioJobs(ownerId));
  if (deps.purgeMediaJobs) {
    await runStep('media_temp_jobs', () => deps.purgeMediaJobs!(ownerId));
  }
  if (deps.purgeUnifiedHands) {
    await runStep('unified_hands_state', () => deps.purgeUnifiedHands!(ownerId));
  }
  if (deps.purgeMultiCredentials) {
    await runStep('multi_byok_credentials', () => deps.purgeMultiCredentials!(ownerId));
  }
  if (deps.purgeCommData) {
    await runStep('communication_hub_data', () => deps.purgeCommData!(ownerId));
  }
  if (deps.clearAiResultCache) {
    await runStep('ai_result_cache', () => deps.clearAiResultCache!(ownerId));
  }
  if (deps.revokeSessions) {
    await runStep('session_revocation', () => deps.revokeSessions!(ownerId));
  }
  await runStep('auth_token_cache', () => deps.evictTokenCaches(ownerId));

  return {
    ok: failedSteps.length === 0,
    ownerId,
    partial: failedSteps.length > 0 && steps.some((s) => s.status === 'completed'),
    failedSteps,
    steps,
    auditRetentionDays: retentionDays,
  };
}
