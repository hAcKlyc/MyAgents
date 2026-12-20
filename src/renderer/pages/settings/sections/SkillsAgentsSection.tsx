import { useBlockBulkClose } from '@/tab-workspace/bulkClose';
import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import GlobalAgentsPanel from '@/components/GlobalAgentsPanel';
import GlobalSkillsPanel from '@/components/GlobalSkillsPanel';
import AgentDetailPanel from '@/components/AgentDetailPanel';
import CommandDetailPanel from '@/components/CommandDetailPanel';
import SkillDetailPanel from '@/components/SkillDetailPanel';
import { ChevronLeftIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { capabilitySelectId, type CapabilityInitialSelect } from '@/../shared/skillsTypes';

interface SkillsAgentsSectionProps {
  initialSelect?: CapabilityInitialSelect;
  onSelectConsumed?: () => void;
}

type Detail = { kind: CapabilityInitialSelect['kind']; name: string; isNew?: boolean };

export function SkillsAgentsSection({ initialSelect, onSelectConsumed }: SkillsAgentsSectionProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [revision, setRevision] = useState({ skills: 0, agents: 0 });
  const editor = useRef<{ isEditing: () => boolean }>(null);
  const consumed = useRef<CapabilityInitialSelect | undefined>(undefined);
  useBlockBulkClose(() => !!editor.current?.isEditing());
  const navigate = (next: Detail | null) => {
    if (editor.current?.isEditing()) {
      toast.warning(t('agentSettings.panel.unsavedWarning'));
      return;
    }
    setDetail(next);
  };

  const consumeSelection = useEffectEvent((initialSelect: CapabilityInitialSelect) => {
    if (initialSelect.scope === 'user') navigate({ kind: initialSelect.kind, name: capabilitySelectId(initialSelect) });
    onSelectConsumed?.();
  });

  useLayoutEffect(() => {
    if (initialSelect && consumed.current !== initialSelect) consumeSelection(initialSelect);
    consumed.current = initialSelect;
  }, [initialSelect]);

  // A late create/import response must not replace an already open editor.
  const open = useCallback((kind: Detail['kind'], name: string, isNew = false) => {
    setDetail(current => current ?? { kind, name, isNew });
  }, []);

  const saved = (close = false) => {
    const group = detail?.kind === 'agent' ? 'agents' : 'skills';
    setRevision(prev => ({ ...prev, [group]: prev[group] + 1 }));
    if (group === 'skills') window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
    if (close) setDetail(null);
  };
  const back = () => navigate(null);
  const Panel = detail?.kind === 'agent' ? AgentDetailPanel : detail?.kind === 'command' ? CommandDetailPanel : SkillDetailPanel;
  const section = useRef<HTMLDivElement>(null);
  const listPosition = useRef<{ top: number; expanded: boolean } | null>(null);
  const inDetail = !!detail;

  useLayoutEffect(() => {
    const scrollArea = section.current?.parentElement;
    if (!scrollArea) return;
    if (inDetail) {
      scrollArea.scrollTop = 0;
    } else if (listPosition.current) {
      const system = section.current?.querySelector<HTMLDetailsElement>('[data-system-skills]');
      if (system) system.open = listPosition.current.expanded;
      scrollArea.scrollTop = listPosition.current.top;
      listPosition.current = null;
    }
  }, [inDetail]);

  // Capture before replacing the rows, while the scroll area still has its full height.
  // Keep the other panel mounted so returning from a sub-agent doesn't reload the list above it.
  return (
    <div ref={section} className="mx-auto flex max-w-4xl flex-col gap-7 px-8 py-8"
      onClickCapture={event => {
        if (inDetail || !(event.target instanceof Element) || !event.target.closest('[data-capability-open]')) return;
        listPosition.current = {
          top: event.currentTarget.parentElement?.scrollTop ?? 0,
          expanded: !!event.currentTarget.querySelector('[data-system-skills][open]'),
        };
      }}>
      <div hidden={inDetail}>
        <GlobalSkillsPanel onOpen={open} revision={revision.skills} />
      </div>
      <div hidden={inDetail}>
        <GlobalAgentsPanel onOpen={open} revision={revision.agents} />
      </div>
      {detail && <div className="space-y-4">
        <button type="button" onClick={back} className="flex items-center gap-1 text-sm text-[var(--ink-muted)] hover:text-[var(--ink)]">
          <ChevronLeftIcon className="h-4 w-4" />
          {t('agentSettings.panel.backToList')}
        </button>
        <div className="min-h-96">
          <Panel key={detail.name} ref={editor} name={detail.name} scope="user"
            onBack={back} onSaved={saved} onDeleted={() => saved(true)} startInEditMode={detail.isNew} />
        </div>
      </div>}
    </div>
  );
}
