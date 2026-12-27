/**
 * UsageStatsPanel - Global token usage statistics panel for Settings page
 */
import { LoaderIcon } from '@/components/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getGlobalStats, type GlobalStats } from '@/api/sessionClient';
import { getAllProviders } from '@/config/services/providerService';
import { formatTokens } from '@/utils/formatTokens';
import './UsageStatsPanel.css';

type TimeRange = '7d' | '30d' | '60d';

const TIME_RANGES: TimeRange[] = ['7d', '30d', '60d'];

type ProviderDisplayInfo = {
    vendor: string;
    name: string;
};

type LoadedStats = {
    range: TimeRange;
    data: GlobalStats;
};

type LoadError = 'no-data' | 'request';

export default function UsageStatsPanel() {
    const { t } = useTranslation('app');
    const [loadedStats, setLoadedStats] = useState<LoadedStats | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState<LoadError | null>(null);
    const [range, setRange] = useState<TimeRange>('30d');
    const [providerInfoMap, setProviderInfoMap] = useState<Record<string, ProviderDisplayInfo>>({});

    useEffect(() => {
        let cancelled = false;

        const loadProviders = async () => {
            try {
                const providers = await getAllProviders();
                if (cancelled) return;

                const mapping: Record<string, ProviderDisplayInfo> = {};
                for (const provider of providers) {
                    mapping[provider.id] = {
                        vendor: provider.vendor,
                        name: provider.name,
                    };
                }
                setProviderInfoMap(mapping);
            } catch {
                // Provider metadata only enriches labels. Usage data remains
                // useful with its persisted providerId when config loading fails.
            }
        };
        loadProviders();
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        let cancelled = false;
        setIsLoading(true);
        setLoadError(null);

        const loadStats = async () => {
            try {
                const data = await getGlobalStats(range);
                if (cancelled) return;

                if (data) {
                    setLoadedStats({ range, data });
                } else {
                    setLoadError('no-data');
                }
            } catch {
                if (!cancelled) {
                    setLoadError('request');
                }
            } finally {
                if (!cancelled) {
                    setIsLoading(false);
                }
            }
        };
        loadStats();
        return () => { cancelled = true; };
    }, [range]);

    const stats = loadedStats?.data ?? null;
    const totalTokens = (stats?.summary.totalInputTokens ?? 0) + (stats?.summary.totalOutputTokens ?? 0);
    const errorMessage = loadError === 'no-data'
        ? t('usageStats.loadDataFailed')
        : loadError === 'request'
            ? t('usageStats.loadFailed')
            : null;

    return (
        <div className="@container space-y-6 text-[var(--ink)] tabular-nums">
            <header className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="settings-page-title">{t('usageStats.title')}</h2>
                <div className="flex flex-wrap items-center justify-end gap-3">
                    {isLoading && stats && (
                        <span className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]" role="status">
                            <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
                            {t('usageStats.loading')}
                        </span>
                    )}
                    <div className="flex gap-0.5 rounded-md bg-[var(--paper-inset)] p-0.5">
                        {TIME_RANGES.map((r) => (
                            <button
                                key={r}
                                onClick={() => setRange(r)}
                                aria-pressed={range === r}
                                className={`min-h-7 rounded-sm px-3 text-xs font-medium transition-colors @sm:min-w-15 ${
                                    range === r
                                        ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                                }`}
                            >
                                {t(`usageStats.ranges.${r}`)}
                            </button>
                        ))}
                    </div>
                </div>
            </header>

            {isLoading && !stats ? (
                <div className="flex h-48 items-center justify-center gap-2 text-[var(--ink-muted)]" role="status">
                    <LoaderIcon className="h-5 w-5 animate-spin" />
                    <span className="text-sm">{t('usageStats.loading')}</span>
                </div>
            ) : errorMessage ? (
                <div className="flex h-48 items-center justify-center text-[var(--error)]">
                    {errorMessage}
                </div>
            ) : stats ? (
                <>
                    <section
                        className="rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] p-4 @2xl:px-6 @2xl:py-5"
                        aria-label={t('usageStats.description')}
                    >
                        <SummaryMetrics stats={stats} totalTokens={totalTokens} />
                        <DailyTrendChart daily={stats.daily} />
                    </section>

                    {/* Model Distribution Table */}
                    <ModelTable
                        key={loadedStats?.range}
                        byModel={stats.byModel}
                        providerInfoMap={providerInfoMap}
                    />
                </>
            ) : null}
        </div>
    );
}

function SummaryMetrics({ stats: { summary }, totalTokens }: { stats: GlobalStats; totalTokens: number }) {
    const { t } = useTranslation('app');
    const metrics = [
        [t('usageStats.summary.totalTokens'), formatTokens(totalTokens)],
        [t('usageStats.summary.inputTokens'), formatTokens(summary.totalInputTokens)],
        [t('usageStats.summary.outputTokens'), formatTokens(summary.totalOutputTokens)],
        [t('usageStats.summary.cacheInput'), formatTokens(summary.totalCacheReadTokens + summary.totalCacheCreationTokens)],
        [t('usageStats.summary.turnCount'), String(summary.turnCount)],
        [t('usageStats.summary.humanQueryCount'), String(summary.humanQueryCount)],
    ];

    return (
        <dl className="usage-metrics grid grid-cols-2 gap-3 border-b border-[var(--line)] pb-5 @sm:grid-cols-3">
            {metrics.map(([label, value], index) => (
                <div key={label} className="self-end">
                    <dt className="text-xs leading-5 text-[var(--ink-muted)]">{label}</dt>
                    <dd className={`mt-1 leading-8 tracking-tight ${index === 0
                        ? 'text-2xl font-semibold @2xl:text-3xl'
                        : 'text-lg font-medium @2xl:text-xl'}`}>
                        {value}
                    </dd>
                </div>
            ))}
        </dl>
    );
}

// ============= Daily Trend Chart =============

interface TooltipState {
    x: number;
    y: number;
    containerWidth: number;
    date: string;
    inputTokens: number;
    outputTokens: number;
    turnCount: number;
    humanQueryCount: number;
}

function DailyTrendChart({ daily }: { daily: GlobalStats['daily'] }) {
    const { t } = useTranslation('app');
    const containerRef = useRef<HTMLDivElement>(null);
    const [tooltip, setTooltip] = useState<TooltipState | null>(null);
    const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

    const handleMouseLeave = useCallback(() => {
        setTooltip(null);
        setHoveredIndex(null);
    }, []);

    const handleBarHover = useCallback((e: React.MouseEvent<HTMLDivElement>, index: number, day: GlobalStats['daily'][number]) => {
        const containerEl = containerRef.current;
        if (!containerEl) return;
        const rect = containerEl.getBoundingClientRect();
        setTooltip({
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
            containerWidth: containerEl.clientWidth,
            date: day.date,
            inputTokens: day.inputTokens,
            outputTokens: day.outputTokens,
            turnCount: day.turnCount,
            humanQueryCount: day.humanQueryCount,
        });
        setHoveredIndex(index);
    }, []);

    const heading = <h3 className="text-base font-semibold">{t('usageStats.dailyTrend')}</h3>;
    if (daily.length === 0) {
        return (
            <div className="pt-5">
                {heading}
                <div className="flex h-48 items-center justify-center text-sm text-[var(--ink-muted)]">
                    {t('usageStats.empty')}
                </div>
            </div>
        );
    }

    // Four equal intervals. Round each step up to a single significant digit.
    const maxTotal = Math.max(...daily.map(d => d.inputTokens + d.outputTokens), 1);
    const unit = 10 ** Math.max(0, Math.floor(Math.log10(maxTotal / 4)));
    const step = Math.ceil(maxTotal / (4 * unit)) * unit;
    // Sample real dates only. Some ranges omit days without usage.
    const labelCount = Math.min(7, daily.length);
    return (
        <div className="usage-trend pt-5">
            <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
                {heading}
                <div className="flex gap-4 text-xs text-[var(--ink-muted)]">
                    <span className="flex items-center gap-1.5">
                        <span className="size-2.5 rounded bg-[var(--usage-input)]" />
                        {t('usageStats.legend.input')}
                    </span>
                    <span className="flex items-center gap-1.5">
                        <span className="size-2.5 rounded bg-[var(--usage-output)]" />
                        {t('usageStats.legend.output')}
                    </span>
                </div>
            </div>
            <div
                ref={containerRef}
                className="usage-plot relative mr-3 mb-7 ml-12 text-xs text-[var(--ink-muted)]"
                onMouseLeave={handleMouseLeave}
            >
                {[0, 1, 2, 3, 4].map(tick => (
                    <div
                        key={tick}
                        className={`absolute w-full border-t border-[var(--line)] ${tick ? 'border-dashed' : ''}`}
                        style={{ bottom: `${tick * 25}%` }}
                        aria-hidden="true"
                    >
                        <span className="absolute right-full mr-2 -translate-y-1/2">
                            {formatTokens(tick * step).replace(/\.0([KM])$/, '$1')}
                        </span>
                    </div>
                ))}
                <div className="absolute inset-0 flex" role="list" aria-label={t('usageStats.dailyTrend')}>
                    {daily.map((day, i) => {
                        const total = day.inputTokens + day.outputTokens;
                        return (
                            <div
                                key={day.date}
                                role="listitem"
                                aria-label={day.date}
                                className={`flex flex-1 cursor-crosshair items-end justify-center rounded-t ${hoveredIndex === i ? 'bg-[var(--accent-warm-subtle)]' : ''}`}
                                onMouseMove={(e) => handleBarHover(e, i, day)}
                            >
                                {total ? (
                                    <div
                                        className="flex min-h-0.5 w-2/3 max-w-12 flex-col overflow-hidden rounded-t"
                                        style={{ height: `${total / step * 25}%` }}
                                    >
                                        <span className="bg-[var(--usage-output)]" style={{ flexGrow: day.outputTokens }} />
                                        <span className="bg-[var(--usage-input)]" style={{ flexGrow: day.inputTokens }} />
                                    </div>
                                ) : (
                                    <span className="h-0.5 w-1/2 max-w-3 rounded bg-[var(--line-strong)]" />
                                )}
                            </div>
                        );
                    })}
                </div>
                {Array.from({ length: labelCount }, (_, i) => {
                    const index = Math.round(i * (daily.length - 1) / Math.max(1, labelCount - 1));
                    const minor = labelCount > 4 && i % 2 === 1 && i !== labelCount - 1;
                    return (
                        <span
                            key={index}
                            className={`absolute top-full mt-2 -translate-x-1/2 whitespace-nowrap ${minor ? 'hidden @lg:block' : ''}`}
                            style={{ left: `${(index + 0.5) / daily.length * 100}%` }}
                        >
                            {daily[index].date.slice(5)}
                        </span>
                    );
                })}

                {/* Tooltip */}
                {tooltip && (
                    <div
                        role="tooltip"
                        className="pointer-events-none absolute z-10 w-max max-w-full rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2 shadow-md"
                        style={{
                            left: tooltip.x < tooltip.containerWidth / 2 ? tooltip.x + 12 : undefined,
                            right: tooltip.x >= tooltip.containerWidth / 2 ? tooltip.containerWidth - tooltip.x + 12 : undefined,
                            top: `clamp(0px, ${tooltip.y - 60}px, 100% - 120px)`,
                        }}
                    >
                        <div className="text-xs font-medium text-[var(--ink)]">{tooltip.date}</div>
                        <div className="mt-1 space-y-0.5 text-xs text-[var(--ink-muted)]">
                            <div>{t('usageStats.tooltip.input', { tokens: formatTokens(tooltip.inputTokens) })}</div>
                            <div>{t('usageStats.tooltip.output', { tokens: formatTokens(tooltip.outputTokens) })}</div>
                            <div>{t('usageStats.tooltip.turns', { count: tooltip.turnCount })}</div>
                            <div>{t('usageStats.tooltip.humanQueries', { count: tooltip.humanQueryCount })}</div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

// ============= Model Distribution Table =============

const ALL_VENDOR = '__all__';
const OTHER_VENDOR = '__other__';

function ModelTable({ byModel, providerInfoMap }: {
    byModel: GlobalStats['byModel'];
    providerInfoMap: Record<string, ProviderDisplayInfo>;
}) {
    const { t } = useTranslation('app');
    const [selectedVendor, setSelectedVendor] = useState(ALL_VENDOR);

    const models = Object.entries(byModel);

    if (models.length === 0) {
        return null;
    }

    // Sort by total tokens descending
    models.sort((a, b) => {
        const totalA = a[1].inputTokens + a[1].outputTokens;
        const totalB = b[1].inputTokens + b[1].outputTokens;
        return totalB - totalA;
    });

    // Derive vendor list from models that have data
    const vendorSet = new Set<string>();
    let hasOther = false;
    for (const [, data] of models) {
        const vendor = data.providerId ? providerInfoMap[data.providerId]?.vendor : undefined;
        if (vendor) {
            vendorSet.add(vendor);
        } else {
            hasOther = true;
        }
    }
    const vendors = [ALL_VENDOR, ...Array.from(vendorSet).sort()];
    if (hasOther) vendors.push(OTHER_VENDOR);

    // Filter models by selected vendor
    const filteredModels = selectedVendor === ALL_VENDOR
        ? models
        : models.filter(([, data]) => {
            const vendor = data.providerId ? providerInfoMap[data.providerId]?.vendor : undefined;
            if (selectedVendor === OTHER_VENDOR) return !vendor;
            return vendor === selectedVendor;
        });

    // Compute filtered total
    const filteredTotal = filteredModels.reduce(
        (sum, [, data]) => sum + data.inputTokens + data.outputTokens, 0,
    );

    const highest = filteredModels[0]?.[1];
    const maxTokens = highest ? highest.inputTokens + highest.outputTokens : 0;

    return (
        <section>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold">{t('usageStats.modelDistribution')}</h3>
                    {selectedVendor !== ALL_VENDOR && (
                        <span className="text-xs text-[var(--ink-muted)]">
                            {t('usageStats.totalConsumption', { tokens: formatTokens(filteredTotal) })}
                        </span>
                    )}
                </div>
                {vendors.length > 2 && (
                    <div className="flex flex-wrap gap-0.5">
                        {vendors.map((v) => (
                            <button
                                key={v}
                                onClick={() => setSelectedVendor(v)}
                                aria-pressed={selectedVendor === v}
                                className={`min-h-7 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                                    selectedVendor === v
                                        ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                                        : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                                }`}
                            >
                                {v === ALL_VENDOR ? t('usageStats.vendors.all') : v === OTHER_VENDOR ? t('usageStats.vendors.other') : v}
                            </button>
                        ))}
                    </div>
                )}
            </div>
            <div className="overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)]">
                <table className="usage-models w-full text-sm">
                    <thead className="bg-[var(--paper)] text-xs font-medium text-[var(--ink-muted)]">
                        <tr>
                            <th>{t('usageStats.table.model')}</th>
                            <th>{t('usageStats.table.totalTokens')}</th>
                            <th>{t('usageStats.table.input')}</th>
                            <th>{t('usageStats.table.output')}</th>
                            <th>{t('usageStats.table.cacheInput')}</th>
                            <th>{t('usageStats.table.count')}</th>
                        </tr>
                    </thead>
                    <tbody className="text-[var(--ink-secondary)]">
                        {filteredModels.map(([key, data]) => {
                            const providerInfo = data.providerId ? providerInfoMap[data.providerId] : undefined;
                            const providerLabel = providerInfo?.name ?? data.providerId;
                            const tokens = data.inputTokens + data.outputTokens;
                            return (
                                <tr key={key} className="border-t border-[var(--line-subtle)] hover:bg-[var(--hover-bg)]">
                                    <td className="text-[var(--ink)]">
                                        <div>{data.model ?? key}</div>
                                        {providerLabel && (
                                            <div className="text-xs text-[var(--ink-muted)]">{providerLabel}</div>
                                        )}
                                    </td>
                                    <td className="font-medium text-[var(--ink)]">
                                        <div className="ml-auto flex max-w-32 items-center justify-end gap-3">
                                            {maxTokens > 0 && (
                                                <span className="mr-auto hidden h-1 w-14 rounded bg-[var(--line-subtle)] @2xl:block" aria-hidden="true">
                                                    <span
                                                        className="block h-full rounded bg-[var(--accent)] opacity-70"
                                                        style={{ width: `${tokens / maxTokens * 100}%` }}
                                                    />
                                                </span>
                                            )}
                                            {formatTokens(tokens)}
                                        </div>
                                    </td>
                                    <td>{formatTokens(data.inputTokens)}</td>
                                    <td>{formatTokens(data.outputTokens)}</td>
                                    <td>{formatTokens(data.cacheReadTokens + data.cacheCreationTokens)}</td>
                                    <td>{data.count}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </section>
    );
}
