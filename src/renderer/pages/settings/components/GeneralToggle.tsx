import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from '@/components/Toast';

interface GeneralToggleProps {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => Promise<boolean | void>;
}

export function GeneralToggle({ label, hint, checked, disabled, onChange }: GeneralToggleProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const hintId = useId();

  async function toggle() {
    if (saving || disabled) return;
    setSaving(true);
    try {
      // Autostart reports failure as false. Config writes reject on failure.
      const result = await onChange(!checked);
      if (result === false) toast.error(t('general.saveFailedRetry'));
    } catch {
      toast.error(t('general.saveFailedRetry'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-row">
      <div className="settings-copy">
        <p className="settings-label">{label}</p>
        {hint && <div id={hintId} className="settings-hint">{hint}</div>}
      </div>
      <button
        type="button"
        className="settings-toggle"
        aria-label={label}
        aria-describedby={hint ? hintId : undefined}
        aria-pressed={checked}
        disabled={disabled}
        aria-disabled={saving || disabled}
        onClick={toggle}
      >
        <span />
      </button>
    </div>
  );
}
