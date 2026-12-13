import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfig } from '@/hooks/useConfig';
import { useToast } from '@/components/Toast';
import { patchAgentProjectConfig } from '@/config/services/agentConfigService';
import type { Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';

export default function WorkspacePlugins({ project, agent }: { project: Project; agent?: AgentConfig }) {
  const { config, patchProject, refreshConfig } = useConfig();
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const selected = agent?.enabledPluginIds ?? project.enabledPluginIds ?? [];
  async function toggle(id: string) {
    const enabledPluginIds = selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id];
    setSaving(true);
    try {
      if (agent) {
        await patchAgentProjectConfig(agent.id, { enabledPluginIds }, project.id, { enabledPluginIds });
      } else {
        await patchProject(project.id, { enabledPluginIds });
      }
      await refreshConfig();
    } catch {
      toast.error(t('agentSettings.common.saveFailed'));
    } finally {
      setSaving(false);
    }
  }
  return (
    <fieldset disabled={saving} className="divide-y divide-[var(--line-subtle)] rounded-xl border border-[var(--line)]">
      {config.plugins?.filter(plugin => config.enabledPlugins?.[plugin.id] === true).map(plugin => (
        <label key={plugin.id} className="flex cursor-pointer items-center gap-3 px-4 py-3">
          <span className="min-w-0 flex-1 break-words text-sm font-medium text-[var(--ink)]">
            {plugin.name}
            {plugin.description && <span className="block text-xs font-normal text-[var(--ink-muted)]">{plugin.description}</span>}
          </span>
          <input type="checkbox" checked={selected.includes(plugin.id)} onChange={() => void toggle(plugin.id)} />
        </label>
      ))}
    </fieldset>
  );
}
