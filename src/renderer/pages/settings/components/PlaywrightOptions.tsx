import { useTranslation } from 'react-i18next';
import CustomSelect from '@/components/CustomSelect';
import {
  defaultPlaywrightBrowser,
  playwrightBrowsers,
  playwrightDevices,
  type PlaywrightOptionError,
} from '../../../../shared/playwrightOptions';

const channelNames: Record<string, string> = {
  chrome: 'Chrome',
  chromium: 'Chromium',
  firefox: 'Firefox',
  webkit: 'WebKit',
  msedge: 'Edge',
};

function channelLabel(value: string) {
  const [channel, variant] = value.split('-');
  const label = channelNames[channel] ?? channel;
  return variant ? label + ' ' + variant[0].toUpperCase() + variant.slice(1) : label;
}

const browsers = playwrightBrowsers.map((value) => ({ value, label: channelLabel(value) }));
const devices = playwrightDevices.map((value) => ({ value, label: value }));

export function PlaywrightOptions({
  browser,
  device,
  error,
  onChange,
}: {
  browser: string;
  device: string;
  error?: PlaywrightOptionError;
  onChange: (choice: { browser: string } | { device: string }) => void;
}) {
  const { t } = useTranslation('settings', { keyPrefix: 'toolbox.dialogs.playwright' });
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="min-w-0">
        <div className="mb-2 text-sm font-medium text-[var(--ink)]">{t('browser')}</div>
        <CustomSelect
          ariaLabel={t('browser')}
          value={browser}
          options={[
            { value: '', label: t('defaultBrowser', { browser: channelLabel(defaultPlaywrightBrowser) }) },
            ...browsers,
          ]}
          placeholder={browser}
          onChange={(value) => onChange({ browser: value })}
        />
      </div>
      <div className="min-w-0">
        <div className="mb-2 text-sm font-medium text-[var(--ink)]">{t('deviceEmulation')}</div>
        <CustomSelect
          ariaLabel={t('deviceEmulation')}
          value={device}
          options={[{ value: '', label: t('noEmulation') }, ...devices]}
          placeholder={device}
          onChange={(value) => onChange({ device: value })}
        />
      </div>
      {error && (
        <p role="alert" className="col-span-full text-xs text-[var(--warning)]">
          {t(`errors.${error}`)}
        </p>
      )}
    </div>
  );
}
