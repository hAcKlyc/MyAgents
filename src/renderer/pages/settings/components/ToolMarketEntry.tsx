import { useTranslation } from 'react-i18next';
import { ArrowUpRightIcon } from '@/components/icons';
import marketStall from '@/assets/onboarding/tool-market-stall.webp';

/** Local bundled artwork; navigation remains owned by App. */
export function ToolMarketEntry({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('capabilities.toolMarketOpen')}
      title={t('capabilities.toolMarketOpen')}
      className="group relative isolate flex h-16 w-44 max-w-full shrink-0 items-center overflow-hidden rounded-xl bg-[var(--accent-warm-subtle)] bg-linear-to-r from-[var(--accent-warm-subtle-a0)] to-[var(--accent-warm-muted)] px-3 @[34rem]:h-20 @[34rem]:w-60 @[34rem]:px-4 @[42rem]:h-24 @[42rem]:w-72 @[42rem]:px-5 text-left transition-colors hover:bg-[var(--accent-warm-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      data-tool-market-entry
    >
      <span className="flex flex-col items-start gap-1">
        <span className="text-sm font-semibold @[34rem]:text-base text-[var(--ink)]">{t('capabilities.marketTitle')}</span>
        <span className="flex items-center gap-1 text-xs font-medium text-[var(--accent-warm)]">
          {t('capabilities.marketAction')}
          <ArrowUpRightIcon className="size-3.5" />
        </span>
      </span>
      <img src={marketStall} alt="" width={480} height={320}
        className="absolute right-0 -z-10 w-16 origin-bottom @[34rem]:w-24 @[42rem]:w-[7.5rem] @[42rem]:right-1 motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-105" />
    </button>
  );
}
