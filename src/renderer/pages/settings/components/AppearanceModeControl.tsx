import { useTranslation } from 'react-i18next';

import type { AppearanceMode } from '@/theme';

import './AppearanceModeControl.css';

interface AppearanceModeControlProps {
  value: AppearanceMode;
  onChange: (mode: AppearanceMode) => void;
}

export function AppearanceModeControl({ value, onChange }: AppearanceModeControlProps) {
  const { t } = useTranslation('settings');
  return (
    <div className="settings-row appearance-row">
      <p className="settings-label">{t('general.appearanceModeTitle')}</p>
      <div className="appearance-options" role="group" aria-label={t('general.appearanceModeTitle')}>
        {(['system', 'light', 'dark'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={value === mode}
            onClick={() => onChange(mode)}
            className="flex min-w-0 flex-col items-center gap-2 rounded-lg text-xs text-[var(--ink-muted)] hover:text-[var(--ink)] aria-pressed:font-medium aria-pressed:text-[var(--ink)]"
          >
            <span className="appearance-preview" aria-hidden="true">
              {mode !== 'dark' && <span className="appearance-scene" />}
              {mode !== 'light' && <span className="appearance-scene appearance-night" />}
            </span>
            {t(`general.appearanceMode.${mode}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
