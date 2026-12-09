import { useId, useState } from 'react';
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
import { AlertIcon, ComposeIcon } from './icons';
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
  const modeGroup = useId();
  const shouldHandoff = canHandoff && handoff;
  const handoffHelp = t('shell.header.handoffHelp');
  const detection = useRuntimeDetections(requested);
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
    beforeOptions={(
      <div role="radiogroup" aria-label={t('shell.header.newChatMode')}
        className="mx-3 mb-1 mt-0.5 grid grid-cols-2 gap-0.5 rounded-[var(--radius-md)] bg-[var(--paper-inset)] p-[3px]">
        {[false, true].map(isHandoff => {
          const id = `${modeGroup}-${isHandoff ? 'handoff' : 'blank'}`;
          return (
            <div key={id} className="relative min-w-0">
              <input
                id={id}
                type="radio"
                name={modeGroup}
                checked={shouldHandoff === isHandoff}
                disabled={isHandoff && !canHandoff}
                onChange={() => setHandoff(isHandoff)}
                className="peer sr-only"
              />
              <div className="flex min-h-8 cursor-pointer items-center justify-center gap-0.5 rounded-[var(--radius-sm)] px-2 py-1 text-center text-sm text-[var(--ink-muted)] motion-safe:transition-colors hover:text-[var(--ink)] peer-checked:bg-[var(--paper-elevated)] peer-checked:font-semibold peer-checked:text-[var(--ink)] peer-checked:shadow-xs peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-1 peer-focus-visible:outline-[var(--accent)] peer-disabled:cursor-not-allowed peer-disabled:[&_label]:opacity-50">
                <label htmlFor={id} className="after:absolute after:inset-0">
                  {t(isHandoff ? 'shell.header.handoffCurrentSession' : 'shell.header.blankChat')}
                </label>
                {isHandoff && (
                  <Tip label={handoffHelp} align="end" wrap className="z-10 shrink-0">
                    <button type="button" aria-label={handoffHelp}
                      className="inline-flex size-6 items-center justify-center rounded-full text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
                      <AlertIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </Tip>
                )}
              </div>
            </div>
          );
        })}
      </div>
    )}
    optionDisabledReason={choice => {
      if (choice === 'dsh' && detection.detections.dsh.installed && !isDshReadyForLaunch(detection.detections.dsh.readiness)) return t('shell.header.runtimeNotReady');
      if (!selection(choice)) return t('shell.header.runtimeProviderUnavailable');
      return undefined;
    }}
    onChange={choice => {
      const target = selection(choice);
      if (target) onSelect?.(target, shouldHandoff);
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
