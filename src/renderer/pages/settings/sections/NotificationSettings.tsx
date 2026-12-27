import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { AlertIcon, ExternalIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import type { AppConfig } from '@/config/types';
import { isTauriEnvironment } from '@/utils/browserMock';
import { GeneralToggle } from '../components/GeneralToggle';

type Permission = 'granted' | 'denied' | 'notDetermined' | 'unknown';

interface NotificationSettingsProps {
  active: boolean;
  config: Pick<AppConfig, 'osNotifications' | 'notificationSound' | 'notificationBadge'>;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
}

export function NotificationSettings({ active, config, updateConfig }: NotificationSettingsProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [blocked, setBlocked] = useState(false);
  const query = useRef(0);
  const enabled = config.osNotifications ?? false;

  useEffect(() => {
    if (!active || !enabled || !isTauriEnvironment()) return;
    let disposed = false;
    // Revisiting the tab or returning from System Settings must never ask for permission.
    const refresh = async () => {
      const id = ++query.current;
      const permission = await invoke<Permission>('cmd_get_notification_permission').catch(() => 'unknown');
      if (!disposed && id === query.current) setBlocked(permission === 'denied');
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.removeEventListener('focus', refresh);
    };
  }, [active, enabled]);

  async function changeNotifications(next: boolean) {
    await updateConfig({ osNotifications: next });
    if (!next || !isTauriEnvironment()) {
      setBlocked(false);
      return;
    }
    const permission = await invoke<Permission>('cmd_request_notification_permission').catch(error => {
      console.warn('[Notification] Permission request failed:', error);
      return 'unknown';
    });
    // A passive read started when the switch turned on may still be in flight.
    if (permission === 'denied' || permission === 'granted') {
      query.current++;
      setBlocked(permission === 'denied');
    }
  }

  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{t('general.notificationTitle')}</h3>
      <div className="settings-surface">
        <GeneralToggle
          label={t('general.notificationEnableTitle')}
          checked={enabled}
          onChange={changeNotifications}
          hint={enabled && blocked && (
            <div className="settings-inline-feedback">
              <span role="status" className="text-[var(--warning)]">
                <AlertIcon className="h-3.5 w-3.5" />{t('general.notificationBlocked')}
              </span>
              <button
                type="button"
                onClick={() => void invoke('cmd_open_notification_settings')
                  .catch(() => toast.error(t('general.notificationSettingsFailed')))}
              >
                {t('general.notificationSettings')}<ExternalIcon className="h-3 w-3" />
              </button>
            </div>
          )}
        />
        {enabled && (
          <>
            <GeneralToggle
              label={t('general.notificationSoundTitle')}
              checked={config.notificationSound ?? false}
              onChange={notificationSound => updateConfig({ notificationSound })}
            />
            <GeneralToggle
              label={t('general.notificationBadgeTitle')}
              hint={t('general.notificationBadgeDescription')}
              checked={config.notificationBadge ?? false}
              onChange={notificationBadge => updateConfig({ notificationBadge })}
            />
          </>
        )}
      </div>
    </section>
  );
}
