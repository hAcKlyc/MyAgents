import { useLayoutEffect, useRef, useState } from 'react';

import GlobalAgentsPanel from '@/components/GlobalAgentsPanel';
import GlobalSkillsPanel from '@/components/GlobalSkillsPanel';
import type { CapabilityInitialSelect } from '@/../shared/skillsTypes';

interface SkillsAgentsSectionProps {
  initialSelect?: CapabilityInitialSelect;
}

export function SkillsAgentsSection({ initialSelect }: SkillsAgentsSectionProps) {
  const [skillsInDetail, setSkillsInDetail] = useState(false);
  const [agentsInDetail, setAgentsInDetail] = useState(false);

  const section = useRef<HTMLDivElement>(null);
  const listPosition = useRef<{ top: number; expanded: boolean } | null>(null);
  const inDetail = skillsInDetail || agentsInDetail;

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
      <div hidden={agentsInDetail}>
        <GlobalSkillsPanel onDetailChange={setSkillsInDetail} initialSelect={agentsInDetail ? undefined : initialSelect} />
      </div>
      <div hidden={skillsInDetail}>
        <GlobalAgentsPanel onDetailChange={setAgentsInDetail} initialSelect={skillsInDetail ? undefined : initialSelect} />
      </div>
    </div>
  );
}
