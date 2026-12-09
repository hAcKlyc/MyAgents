import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isAgentRuntimeSelectorAvailable, runtimeSourceForRuntimeType } from '../../shared/types/runtime';
import { isProviderModelCompatibleWithRuntime, projectProvidersForRuntime } from '../../shared/runtimeProviderProjection';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import { managedCodexAgentModel } from '../../shared/providerExecution';
import type { AgentConfig } from '../../shared/types/agent';
import type { PrimaryRuntimeSelection } from '@/api/primarySessionClient';
import { useConfigData } from '@/config/useConfigData';
import { resolveBuiltinSelection } from '@/config/configService';
import type { Project } from '@/config/types';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import RuntimeSelector from './RuntimeSelector';
import Tip from './Tip';
import { ComposeIcon, InfoIcon } from './icons';
import { isDshReadyForLaunch, type RuntimeOption } from './runtimePresentation';

interface Props {
  compact: boolean;
  current: RuntimeOption;
  project?: Project;
  agent?: AgentConfig;
  canHandoff?: boolean;
  onNew: () => Promise<boolean>;
  onSelect?: (selection: PrimaryRuntimeSelection, handoff: boolean) => void;
}

function RuntimeDropdown({ current, project, agent, canHandoff = false, onSelect }: Props) {
  const { t } = useTranslation('chat');
  const { config, providers, apiKeys, providerVerifyStatus } = useConfigData();
  const [requested, setRequested] = useState(false);
  const [handoff, setHandoff] = useState(false);
  const detection = useRuntimeDetections(requested);
  const handoffHelp = t('shell.header.handoffHelp');
  function selection(choice: RuntimeOption): PrimaryRuntimeSelection | undefined {
    if (choice === 'managed-codex') return {
      runtime: 'codex', runtimeSource: 'managed-provider', providerId: CODEX_SUBSCRIPTION_PROVIDER_ID, model: managedCodexAgentModel(agent),
    };
    if (choice !== 'builtin' && choice !== 'dsh') return { runtime: choice, runtimeSource: 'system-cli' };
    const pair = resolveBuiltinSelection({ agent, workspace: project }, config,
      projectProvidersForRuntime(providers, choice), apiKeys, providerVerifyStatus);
    if (!pair || !isProviderModelCompatibleWithRuntime(choice, pair.provider, pair.model)) return undefined;
    return { runtime: choice, runtimeSource: runtimeSourceForRuntimeType(choice), providerId: pair.provider.id, model: pair.model };
  }
  return <RuntimeSelector variant="new-chat" value={current} managedCodexConfig={config}
    detections={detection.detections} detecting={detection.detecting} detectionFailed={detection.detectionFailed}
    onOpenChange={open => { if (open) setRequested(true); else setHandoff(false); }} onDetectAgain={detection.retry}
    headerAction={(
      <div className="flex shrink-0 items-center gap-1 text-xs text-[var(--ink)]">
        <label className="inline-flex min-h-8 items-center gap-1.5 has-[:disabled]:text-[var(--ink-muted)]">
          <input
            type="checkbox"
            checked={canHandoff && handoff}
            disabled={!canHandoff}
            onChange={event => setHandoff(event.currentTarget.checked)}
            className="size-4 accent-[var(--accent)]"
          />
          {t('shell.header.handoffCurrentSession')}
        </label>
        <Tip label={handoffHelp} align="end">
          <button type="button" aria-label={handoffHelp}
            className="inline-flex size-8 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            <InfoIcon className="size-4" aria-hidden="true" />
          </button>
        </Tip>
      </div>
    )}
    optionDisabledReason={choice => {
      if (choice === 'dsh' && detection.detections.dsh.installed && !isDshReadyForLaunch(detection.detections.dsh.readiness)) return t('shell.header.runtimeNotReady');
      if (!selection(choice)) return t('shell.header.runtimeProviderUnavailable');
      return undefined;
    }}
    onChange={choice => {
      const target = selection(choice);
      if (target) onSelect?.(target, canHandoff && handoff);
    }}
  />;
}

export default function NewChatSplitButton(props: Props) {
  const { t } = useTranslation('chat');
  const showOptions = isAgentRuntimeSelectorAvailable() && !!props.onSelect;
  return <div className="inline-flex items-center whitespace-nowrap text-[var(--ink-muted)]">
    <button type="button" onClick={() => void props.onNew()} title={t('shell.header.newChat')}
      className={`flex items-center gap-1.5 px-2 py-1.5 text-sm font-medium transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] ${showOptions ? 'rounded-l-lg' : 'rounded-lg'}`}>
      <ComposeIcon className="h-3.5 w-3.5 shrink-0" />
      {!props.compact && <span>{t('shell.header.newChatShort')}</span>}
    </button>
    {showOptions && <><span aria-hidden className="h-3.5 w-px bg-[var(--line)]" /><RuntimeDropdown {...props} /></>}
  </div>;
}
