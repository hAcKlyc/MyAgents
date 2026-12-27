import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiPostJson } from '@/api/apiFetch';

export function BrowserCheck({ serverId }: { serverId: string }) {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<
    'inspect' | 'checking' | 'ok' | 'partial' | 'failed' | 'missing' | 'invalid'
  >('inspect');
  const inspect = async () => {
    setStatus('checking');
    try {
      const result = await apiPostJson<{ success: boolean; code: string }>(
        '/api/browser/inspect',
        { serverId },
      );
      setStatus(
        result.success
          ? result.code === 'BROWSER_CONFIGURATION_ONLY'
            ? 'partial'
            : 'ok'
          : result.code === 'BROWSER_RESOURCE_NOT_READY' || result.code === 'BROWSER_RESOURCE_NOT_INSTALLED'
            ? 'missing'
            : result.code === 'BROWSER_INVALID_CONFIG'
              ? 'invalid'
              : 'failed',
      );
    } catch {
      setStatus('failed');
    }
  };
  return (
    <div className="mt-2 flex items-center gap-2 text-xs">
      <button
        type="button"
        onClick={() => void inspect()}
        disabled={status === 'checking'}
        className="rounded border border-[var(--line)] px-2 py-1 text-[var(--ink)]"
      >
        {t(
          status === 'checking'
            ? 'toolbox.browserCheck.checking'
            : 'toolbox.browserCheck.inspect',
        )}
      </button>
      {status !== 'checking' && status !== 'inspect' && (
        <span role="status" className="text-[var(--ink-muted)]">
          {t(`toolbox.browserCheck.${status}`)}
        </span>
      )}
    </div>
  );
}
