import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decryptTokenValueForTest,
  encryptTokenValueForTest,
} from '../server-social-oauth.ts';
import {
  approveVariant,
  buildCampaignSummaries,
  cancelPublishingJob,
  createIndependentVariant,
  enqueuePublishingJob,
  initPublishingStorage,
  listJobsForOwner,
  listVariantsForOwner,
  rejectVariant,
  reschedulePublishingJob,
  updateVariantIndependently,
} from '../server-publishing-engine.ts';
import {
  issueStudioApprovalTokenForTest,
  verifyStudioApprovalToken,
} from '../server-studio-engine.ts';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-audit-test-'));
  try {
    await test('OAuth token encryption AES-256-GCM round-trip', () => {
      const secret = 'oauth-token-roundtrip-check-987654321';
      const env = encryptTokenValueForTest(secret);
      assert.ok(env.iv && env.tag && env.ciphertext);
      assert.notEqual(env.ciphertext, secret);
      assert.equal(decryptTokenValueForTest(env), secret);
    });

    await test('OAuth token encryption rejects tampered ciphertext', () => {
      const env = encryptTokenValueForTest('sensitive-refresh-token');
      const flipped = Buffer.from(env.ciphertext, 'base64');
      flipped[0] = flipped[0] ^ 0xff;
      assert.throws(() =>
        decryptTokenValueForTest({ ...env, ciphertext: flipped.toString('base64') })
      );
    });

    await initPublishingStorage({
      sqlitePath: path.join(tempDir, 'publishing.sqlite'),
      jsonPath: path.join(tempDir, 'publishing.json'),
    });

    const ownerA = 'audit-owner-a';
    const ownerB = 'audit-owner-b';
    const contentId = 'content-audit-1';
    const campaignId = 'camp-audit-q4';

    const vInsta = createIndependentVariant({
      ownerId: ownerA,
      contentId,
      campaignId,
      platform: 'instagram',
      title: 'IG Launch Reel',
      caption: 'Original IG caption',
      timezone: 'UTC',
    });
    const vYt = createIndependentVariant({
      ownerId: ownerA,
      contentId,
      campaignId,
      platform: 'youtube',
      title: 'YT Launch Short',
      caption: 'Original YT caption',
      timezone: 'UTC',
    });

    await test('campaignId is preserved on created variants', () => {
      assert.equal(vInsta.campaignId, campaignId);
      assert.equal(vYt.campaignId, campaignId);
      const loaded = listVariantsForOwner(ownerA);
      assert.equal(loaded.length, 2);
      assert.ok(loaded.every((v) => v.campaignId === campaignId));
    });

    await test('editing one platform variant does not mutate another', () => {
      const updated = updateVariantIndependently(ownerA, vInsta.id, {
        caption: 'Updated IG caption only',
      });
      assert.ok(updated);
      assert.equal(updated.caption, 'Updated IG caption only');
      const loaded = listVariantsForOwner(ownerA);
      const yt = loaded.find((v) => v.id === vYt.id);
      assert.equal(yt?.caption, 'Original YT caption');
    });

    await test('cross-owner access is denied for edit and enqueue', () => {
      const crossEdit = updateVariantIndependently(ownerB, vInsta.id, {
        caption: 'hijacked',
      });
      assert.equal(crossEdit, null);
      const crossEnqueue = enqueuePublishingJob({
        ownerId: ownerB,
        variantId: vInsta.id,
        timezone: 'UTC',
      });
      assert.equal(crossEnqueue.ok, false);
      assert.equal(crossEnqueue.code, 404);
    });

    await test('approval gate blocks enqueue until explicitly approved', () => {
      const blocked = enqueuePublishingJob({
        ownerId: ownerA,
        variantId: vInsta.id,
        timezone: 'UTC',
        mode: 'manual',
      });
      assert.equal(blocked.ok, false);
      const approved = approveVariant(ownerA, vInsta.id, 'tester@example.com');
      assert.ok(approved);
      assert.equal(approved.approvalStatus, 'approved');
    });

    await test('enqueue prevents duplicate jobs for same variant and schedule', () => {
      const scheduledAt = new Date(Date.now() + 3600_000).toISOString();
      const first = enqueuePublishingJob({
        ownerId: ownerA,
        variantId: vInsta.id,
        contentTitle: 'IG Launch Reel',
        scheduledAt,
        timezone: 'Asia/Kolkata',
        mode: 'manual',
      });
      assert.equal(first.ok, true);
      assert.ok(first.job);
      assert.equal(first.job.contentId, contentId);

      const dup = enqueuePublishingJob({
        ownerId: ownerA,
        variantId: vInsta.id,
        contentTitle: 'IG Launch Reel',
        scheduledAt,
        timezone: 'Asia/Kolkata',
        mode: 'manual',
      });
      assert.equal(dup.ok, true);
      assert.equal(dup.duplicatePrevented, true);
      assert.equal(dup.job?.id, first.job.id);
    });

    await test('reschedule updates timezone and timestamp, cancel marks cancelled, campaign summary groups correctly', () => {
      const jobs = listJobsForOwner(ownerA);
      assert.equal(jobs.length, 1);
      const jobId = jobs[0].id;
      const newTime = new Date(Date.now() + 7200_000).toISOString();
      const rescheduled = reschedulePublishingJob(ownerA, jobId, newTime, 'America/New_York');
      assert.ok(rescheduled);
      assert.equal(rescheduled.timezone, 'America/New_York');
      assert.equal(rescheduled.scheduledAt, newTime);

      const cancelled = cancelPublishingJob(ownerA, jobId, 'audit cleanup');
      assert.ok(cancelled);
      assert.equal(cancelled.status, 'cancelled');

      const summaries = buildCampaignSummaries(listJobsForOwner(ownerA));
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0].total, 1);
      assert.equal(summaries[0].cancelled, 1);
    });

    await test('reject marks variant rejected and blocks enqueue', () => {
      const rejected = rejectVariant(ownerA, vYt.id, 'needs copy polish');
      assert.ok(rejected);
      assert.equal(rejected.approvalStatus, 'rejected');
      const blocked = enqueuePublishingJob({
        ownerId: ownerA,
        variantId: vYt.id,
        timezone: 'UTC',
        mode: 'manual',
      });
      assert.equal(blocked.ok, false);
    });

    await test('studio cost approval token verifies valid quote and rejects tamper, wrong owner, changed params, and expiry', () => {
      const token = issueStudioApprovalTokenForTest({
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        maxEstimatedUsd: 0.75,
      });
      const ok = verifyStudioApprovalToken({
        token,
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        estimatedUsd: 0.75,
      });
      assert.equal(ok.ok, true);

      const wrongOwner = verifyStudioApprovalToken({
        token,
        ownerId: 'fb:user-beta',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        estimatedUsd: 0.75,
      });
      assert.equal(wrongOwner.ok, false);

      const changedRes = verifyStudioApprovalToken({
        token,
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '4k',
        durationSec: 5,
        estimatedUsd: 0.75,
      });
      assert.equal(changedRes.ok, false);

      const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
      const badSig = verifyStudioApprovalToken({
        token: tampered,
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        estimatedUsd: 0.75,
      });
      assert.equal(badSig.ok, false);

      const expiredToken = issueStudioApprovalTokenForTest({
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        maxEstimatedUsd: 0.75,
        ttlMs: -1000,
      });
      const expired = verifyStudioApprovalToken({
        token: expiredToken,
        ownerId: 'fb:user-alpha',
        provider: 'google_veo_31',
        model: 'veo-3.1-fast-generate-001',
        resolution: '720p',
        durationSec: 5,
        estimatedUsd: 0.75,
      });
      assert.equal(expired.ok, false);
    });

    console.log(`\nALL AUDIT FIX TESTS PASSED (${passed} assertions)`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('AUDIT FIX TEST FAILED:', err);
  process.exit(1);
});
