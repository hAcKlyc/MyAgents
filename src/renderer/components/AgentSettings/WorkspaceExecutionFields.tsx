import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronRightIcon, ChevronDownIcon } from '@/components/icons';
import { PERMISSION_MODES, type Provider } from '@/config/types';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { useConfig } from '@/hooks/useConfig';
import type { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import RuntimeSelector from '../RuntimeSelector';
import { GroupedModelList, providerModelGroups } from '../GroupedModelList';
import type { RuntimeOption } from '../runtimePresentation';
import { PermissionModeIcon, PermissionModeMenuContent, type PermissionModeMenuItem } from '../PermissionModeMenu';
import { Popover } from '../ui/Popover';

export const workspaceFieldLabelClass = 'w-[var(--workspace-field-label-width,5rem)] shrink-0 text-sm text-[var(--ink-muted)]';
export const executionInputClass = 'min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] hover:border-[var(--line-strong)]';

export function WorkspaceProviderModelField({
  compact, open, onOpenChange, providers, providerId, modelId, summary, providerUnavailable, onSelect,
}: {
  compact?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: readonly Provider[];
  providerId?: string;
  modelId?: string;
  summary?: string;
  providerUnavailable?: boolean;
  onSelect: (providerId: string, model: string) => void;
}) {
  const { t } = useTranslation('settings');
  const { t: chat } = useTranslation('chat');
  const Chevron = compact ? ChevronDownIcon : ChevronRightIcon;
  const anchor = useRef<HTMLButtonElement>(null);
  const dismiss = () => onOpenChange(false);
  const groups = providerModelGroups(providers, (provider, model) => {
    onSelect(provider, model);
    dismiss();
  });
  return (
    <div className={compact ? 'workspace-choice workspace-model' : 'relative flex items-center gap-3'}>
      <label className={workspaceFieldLabelClass}>{t('agentSettings.basics.model')}</label>
      <button type="button" ref={anchor} aria-expanded={open}
        className={`${executionInputClass} flex items-center justify-between gap-2 text-left`}
        onClick={() => onOpenChange(!open)}>
        <span className={`min-w-0 truncate ${summary ? '' : 'text-[var(--ink-muted)]'}`} title={summary}>
          {summary ?? chat('input.selectModel')}
        </span>
        {providerUnavailable && (
          <span className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-[var(--warning)]"
            title={t('agentSettings.basics.providerUnavailableTitle')}>
            ⚠ {t('agentSettings.basics.unavailable')}
          </span>
        )}
        <Chevron className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
      </button>
      <Popover open={open} onClose={dismiss} anchorRef={anchor} placement="bottom-start"
        className="flex w-80 max-w-[calc(100vw-16px)] flex-col rounded-xl">
        {groups.length ? (
          <GroupedModelList groups={groups} selectedGroupId={providerId} selectedModelId={modelId}
            onDismiss={dismiss} />
        ) : (
          <div className="px-3 py-3">
            <p className="mb-2 text-xs leading-relaxed text-[var(--ink-muted)]">{t('agentSettings.basics.noProviders')}</p>
            <button type="button" className="text-xs font-medium text-[var(--accent-warm)] hover:underline"
              onClick={() => {
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'providers' } }));
                dismiss();
              }}>
              {t('agentSettings.basics.openProviderSettings')}
            </button>
          </div>
        )}
      </Popover>
    </div>
  );
}

export function permissionText(mode: string | null | undefined, t: TFunction<'settings'>): PermissionModeMenuItem {
  const value = mode === 'fullAgency' || mode === 'auto' || mode === 'plan' ? mode : 'plan';
  return { value, icon: PERMISSION_MODES.find(item => item.value === value)?.icon, label: t(`agentSettings.permission.${value}`),
    description: t(`agentSettings.permission.${value}Description`) };
}

export function WorkspaceRuntimeField({ value, detection, onChange, allowUnavailable, compact, help }: {
  compact?: boolean;
  help?: ReactNode;
  value: RuntimeOption;
  detection: ReturnType<typeof useRuntimeDetections>;
  onChange: (value: RuntimeOption) => void;
  allowUnavailable?: boolean;
}) {
  const { t } = useTranslation('settings');
  const { config } = useConfig();
  return (
    <div className={compact ? 'workspace-runtime' : 'flex items-center gap-3'}>
      <span className={workspaceFieldLabelClass}>{t('agentSettings.basics.runtime')}</span>
      <div className={help ? 'workspace-runtime-with-help flex min-w-0 flex-1 items-center gap-1 pr-6' : 'min-w-0 flex-1'}>
        <RuntimeSelector managedCodexConfig={config} value={value} detections={detection.detections}
          detecting={detection.detecting} detectionFailed={detection.detectionFailed} onDetectAgain={detection.retry}
          onChange={onChange} variant="panel" allowUnavailable={allowUnavailable} />
        {help}
      </div>
    </div>
  );
}

export function WorkspacePermissionField({ items, value, onChange, compact }: {
  compact?: boolean;
  items: PermissionModeMenuItem[];
  value: Pick<PermissionModeMenuItem, 'value' | 'label' | 'icon'>;
  onChange: (mode: string) => void;
}) {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  useCloseLayer(() => { if (!open) return false; setOpen(false); return true; }, open ? 260 : -1);
  const Chevron = compact ? ChevronDownIcon : ChevronRightIcon;
  const anchor = useRef<HTMLButtonElement>(null);
  const label = t('agentSettings.basics.permission');
  return (
    <div className={compact ? 'workspace-choice' : 'relative flex items-center gap-3'}>
      <span className={workspaceFieldLabelClass}>{label}</span>
      <button type="button" ref={anchor} aria-label={`${label} ${value.label}`} aria-expanded={open}
        className={`${executionInputClass} flex items-center justify-between text-left`} onClick={() => setOpen(!open)}>
        <span className="flex items-center gap-1.5">
          {!compact && <PermissionModeIcon value={value.value} fallback={value.icon} className="h-4 w-4 shrink-0" />}
          {value.label}
        </span>
        <Chevron className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} placement="bottom-start" className="w-72 py-1">
        <PermissionModeMenuContent items={items} selectedValue={value.value} header={tChat('input.permissionModeHeader')}
          onSelect={mode => { onChange(mode); setOpen(false); }} />
      </Popover>
    </div>
  );
}
