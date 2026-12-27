import { useTranslation } from 'react-i18next';

import type { SpaceEnvironment } from '@/../shared/config-types';

interface SpaceEnvironmentSwitchProps {
  activeEnvironment: SpaceEnvironment;
  origin: string;
  onChange: (environment: SpaceEnvironment) => void;
}

export function SpaceEnvironmentSwitch({
  activeEnvironment,
  origin,
  onChange,
}: SpaceEnvironmentSwitchProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="settings-row">
      <div className="settings-copy">
        <p className="settings-label">{t('about.developer.spaceEnvironmentTitle')}</p>
        <p className="settings-hint">
          {t('about.developer.spaceEnvironmentDescription', { origin })}
        </p>
      </div>
      <div className="settings-segment" role="group" aria-label={t('about.developer.spaceEnvironmentTitle')}>
        {(['production', 'dev'] as const).map((environment) => (
          <button
            key={environment}
            type="button"
            onClick={() => onChange(environment)}
            aria-pressed={activeEnvironment === environment}
          >
            {t(`about.developer.spaceEnvironment.${environment}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
