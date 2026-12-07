import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronRightIcon } from '@/components/icons';
import { PERMISSION_MODES } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import type { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import RuntimeSelector from '../RuntimeSelector';
import type { RuntimeOption } from '../runtimePresentation';
import { PermissionModeIcon, PermissionModeMenuContent, type PermissionModeMenuItem } from '../PermissionModeMenu';
import { Popover } from '../ui/Popover';

export const executionInputClass = 'min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] hover:border-[var(--line-strong)]';

export function permissionText(mode: string | null | undefined, t: TFunction<'settings'>): PermissionModeMenuItem {
  const value = mode === 'fullAgency' || mode === 'auto' || mode === 'plan' ? mode : 'plan';
  return { value, icon: PERMISSION_MODES.find(item => item.value === value)?.icon, label: t(`agentSettings.permission.${value}`),
    description: t(`agentSettings.permission.${value}Description`) };
}

export function WorkspaceRuntimeField({ value, detection, onChange, allowUnavailable }: {
  value: RuntimeOption;
  detection: ReturnType<typeof useRuntimeDetections>;
  onChange: (value: RuntimeOption) => void;
  allowUnavailable?: boolean;
}) {
  const { t } = useTranslation('settings');
  const { config } = useConfig();
  return (
    <div className="flex items-center gap-3">
      <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.runtime')}</span>
      <div className="min-w-0 flex-1">
        <RuntimeSelector managedCodexConfig={config} value={value} detections={detection.detections}
          detecting={detection.detecting} detectionFailed={detection.detectionFailed} onDetectAgain={detection.retry}
          onChange={onChange} variant="panel" allowUnavailable={allowUnavailable} />
      </div>
    </div>
  );
}

export function WorkspacePermissionField({ items, value, onChange }: {
  items: PermissionModeMenuItem[];
  value: Pick<PermissionModeMenuItem, 'value' | 'label' | 'icon'>;
  onChange: (mode: string) => void;
}) {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const label = t('agentSettings.basics.permission');
  return (
    <div className="relative flex items-center gap-3">
      <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{label}</span>
      <button type="button" ref={anchor} aria-label={`${label} ${value.label}`} aria-expanded={open}
        className={`${executionInputClass} flex items-center justify-between text-left`} onClick={() => setOpen(!open)}>
        <span className="flex items-center gap-1.5">
          <PermissionModeIcon value={value.value} fallback={value.icon} className="h-4 w-4 shrink-0" />
          {value.label}
        </span>
        <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} placement="bottom-start" className="w-72 py-1">
        <PermissionModeMenuContent items={items} selectedValue={value.value} header={tChat('input.permissionModeHeader')}
          onSelect={mode => { onChange(mode); setOpen(false); }} />
      </Popover>
    </div>
  );
}
