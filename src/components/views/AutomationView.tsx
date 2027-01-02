import { useState } from 'react';
import { MonitorCog } from 'lucide-react';
import type { SavedWorkflow } from '../../types/jarvis';
import { DesktopHandsSkillsLibrary } from '../DesktopHandsSkillsLibrary';
import { DesktopHandsWorkflowsView } from '../DesktopHandsWorkflowViews';
import { PageHeader, SegmentedTabs, SurfaceCard } from '../ui/SectionPrimitives';

type AutomationTab = 'skills' | 'workflows';

const TABS: readonly { id: AutomationTab; label: string }[] = [
  { id: 'skills', label: 'Skills & History' },
  { id: 'workflows', label: 'Saved Workflows' },
];

interface AutomationViewProps {
  workflows: SavedWorkflow[];
  bridgeConnected: boolean;
  onRunSkillGoal: (goal: string, variables?: Record<string, string>, skillId?: string) => void;
  onRunWorkflow: (workflow: SavedWorkflow) => void;
  onDeleteWorkflow: (id: string) => Promise<void>;
  onOpenComputerControl: () => void;
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
}

export function AutomationView({
  workflows,
  bridgeConnected,
  onRunSkillGoal,
  onRunWorkflow,
  onDeleteWorkflow,
  onOpenComputerControl,
  onNotify,
}: AutomationViewProps) {
  const [tab, setTab] = useState<AutomationTab>('skills');

  return (
    <div className="flex flex-col gap-6 max-w-[1320px] w-full mx-auto">
      <PageHeader
        title="Automation"
        description="Browse compiled desktop skills, saved multi-step workflows, and execution history. Runs execute inside Computer Control with existing safety checks."
        actions={
          <button
            type="button"
            onClick={onOpenComputerControl}
            className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer whitespace-nowrap"
          >
            <MonitorCog className="w-4 h-4 text-primary" strokeWidth={1.75} aria-hidden="true" />
            Open Computer Control
          </button>
        }
      />

      <SegmentedTabs
        ariaLabel="Automation sections"
        options={TABS.map((t) => ({
          ...t,
          count: t.id === 'workflows' ? workflows.length : undefined,
        }))}
        activeId={tab}
        onChange={setTab}
      />

      <SurfaceCard className="overflow-hidden">
        {tab === 'skills' ? (
          <DesktopHandsSkillsLibrary
            legacyWorkflows={workflows}
            onRunSkillGoal={onRunSkillGoal}
            onNotify={onNotify}
          />
        ) : (
          <DesktopHandsWorkflowsView
            workflows={workflows}
            isBusy={false}
            bridgeConnected={bridgeConnected}
            onRunWorkflow={(wf) => onRunWorkflow(wf)}
            onEditWorkflow={() => onOpenComputerControl()}
            onDeleteWorkflow={onDeleteWorkflow}
            onRecordNew={onOpenComputerControl}
          />
        )}
      </SurfaceCard>
    </div>
  );
}
