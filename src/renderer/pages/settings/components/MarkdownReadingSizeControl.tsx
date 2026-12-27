import { useTranslation } from 'react-i18next';

import type { MarkdownReadingSize } from '../../../../shared/config-types';

interface MarkdownReadingSizeControlProps {
  value: MarkdownReadingSize;
  onChange: (size: MarkdownReadingSize) => void;
}

export function MarkdownReadingSizeControl({ value, onChange }: MarkdownReadingSizeControlProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="settings-row">
      <div className="settings-copy">
        <p className="settings-label">{t('general.markdownReadingSizeTitle')}</p>
        <p className="settings-hint">{t('general.markdownReadingSizeDescription')}</p>
      </div>
      <div className="settings-segment" role="group" aria-label={t('general.markdownReadingSizeTitle')}>
        {(['standard', 'large'] as const).map(size => (
          <button
            key={size}
            type="button"
            aria-pressed={value === size}
            onClick={() => onChange(size)}
          >
            {t(`general.markdownReadingSize.${size}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
