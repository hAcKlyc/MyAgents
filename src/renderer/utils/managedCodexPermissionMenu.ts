import type { TFunction } from 'i18next';
import { managedCodexRuntimePermissionToProviderPermission } from '../../shared/providerExecution';
import type { PermissionModeMenuItem } from '@/components/PermissionModeMenu';

// Managed Codex requests human approval in read-only mode. Its workspace-write
// mode uses the automatic reviewer, so its CLI-equivalent label is "Approve for me".
export function managedCodexPermissionMenu(t: TFunction<'chat'>, values: 'runtime' | 'product'): PermissionModeMenuItem[] {
  return [
    { value: 'suggest', label: t('input.permissionModes.auto-edit.label'), description: t('input.permissionModes.suggest.description') },
    { value: 'auto-edit', label: t('input.permissionModes.full-auto.label'), description: t('input.permissionModes.full-auto.description') },
    { value: 'no-restrictions', label: t('input.permissionModes.no-restrictions.label'), description: t('input.permissionModes.no-restrictions.description') },
  ].map(item => values === 'runtime' ? item : { ...item, value: managedCodexRuntimePermissionToProviderPermission(item.value)! });
}
