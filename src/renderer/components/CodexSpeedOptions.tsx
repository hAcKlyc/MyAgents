import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import { CheckIcon } from './icons';

export function useCodexSpeed(model?: RuntimeModelInfo, selected = 'default') {
  const { t } = useTranslation('chat');
  const options = [
    { id: 'default', name: t('input.standardSpeed'), hint: '' },
    ...(model?.serviceTiers ?? []).map(tier => {
      const rate = tier.description.match(/\b(\d+(?:\.\d+)?)\s*[x×]\s+speed\b/i)?.[1];
      return {
        id: tier.id,
        name: tier.id === 'priority' ? t('input.fastSpeed')
          : tier.id === 'ultrafast' ? t('input.ultrafastSpeed') : tier.name,
        hint: rate ? t('input.speedMultiplier', { rate }) : t('input.speedUsage'),
      };
    }),
  ];
  const current = options.find(item => item.id === selected);
  return {
    options,
    selected,
    focusId: current?.id ?? 'default',
    visible: options.length > 1 || selected !== 'default',
    name: current?.name ?? t('input.unavailableSpeed'),
    hint: current ? [current.name, current.hint].filter(Boolean).join(' · ') : t('input.speedUnavailable'),
  };
}

export function CodexSpeedOptions({ speed, onSelect, focusRef, onBack }: {
  focusRef?: Ref<HTMLButtonElement>;
  onBack?: () => void;
  speed: ReturnType<typeof useCodexSpeed>;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div
      role="group"
      aria-label={t('input.speed')}
      className="p-1"
      onKeyDown={event => {
        if (event.key === 'ArrowLeft' && onBack) {
          event.preventDefault();
          onBack();
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll('button'));
        const index = items.indexOf(event.target as HTMLButtonElement);
        items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      }}
    >
      {speed.options.map(({ id, name, hint }) => (
        <button
          key={id}
          ref={id === speed.focusId ? focusRef : undefined}
          type="button"
          aria-pressed={speed.selected === id}
          className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm text-[var(--ink)] hover:bg-[var(--hover-bg)] aria-pressed:bg-[var(--accent)]/10 aria-pressed:font-medium aria-pressed:text-[var(--accent)]"
          onClick={event => {
            event.stopPropagation();
            onSelect(id);
          }}
        >
          <span className="min-w-0">
            <span className="block truncate">{name}</span>
            {hint && <span className="block text-xs font-normal text-[var(--ink-muted)]">{hint}</span>}
          </span>
          {speed.selected === id && <CheckIcon aria-hidden="true" className="size-4 shrink-0" />}
        </button>
      ))}
    </div>
  );
}
