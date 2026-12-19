import { Fragment, memo, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import CustomSelect from '@/components/CustomSelect';
import { ArrowUpRightIcon } from '@/components/icons';
import Tip from '@/components/Tip';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { MYAGENTS_RELEASES_URL } from '@/pages/settings/settingsSections';
import type { DirectoryEntry } from './releaseHistory';

export function dateLabels(language: string) {
  const calendar = (format: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(language, { ...format, timeZone: 'UTC' });
  const month = calendar({ year: 'numeric', month: 'long' });
  const full = calendar({ year: 'numeric', month: 'long', day: 'numeric' });
  return (date: string) => {
    const day = new Date(date);
    const spaced = (label: string) => language.startsWith('zh') ? label.replace(/(\d+)([年月日])/g, '$1 $2 ').trim() : label;
    return {
      full: spaced(full.format(day)),
      month: spaced(month.format(day)),
      day: day.getUTCDate() + (language.startsWith('zh') ? ' 日' : ''),
    };
  };
}

interface DirectoryProps {
  rows: DirectoryEntry[];
  selected: string;
  pinned?: string;
  currentVersion: string;
  current?: string;
  onSelect: (version: string) => void;
  onLink: (url: string) => void;
}

export const ReleaseDirectory = memo(function ReleaseDirectory({
  rows, selected, pinned, current, currentVersion, onSelect, onLink,
}: DirectoryProps) {
  const { t, i18n } = useTranslation('app', { keyPrefix: 'releaseNotes' });
  const labels = useMemo(() => dateLabels(i18n.language), [i18n.language]);
  const aside = useRef<HTMLElement>(null);
  const focusSelection = useRef(false);
  const rest = rows.filter(row => row.version !== pinned);
  const pin = rows.find(row => row.version === pinned);

  useLayoutEffect(() => {
    const active = aside.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (focusSelection.current) active?.focus({ preventScroll: true });
    focusSelection.current = false;
    active?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeComposingEvent(event)) return;
    const index = rows.findIndex(row => row.version === selected);
    const next = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== index && rows[next]) {
      focusSelection.current = !event.currentTarget.closest('.rn-picker');
      onSelect(rows[next].version);
    }
  };

  const button = ({ version, date }: DirectoryEntry) => <button
    type="button" className={version.length > 7 ? 'rn-row rn-long-version' : 'rn-row'} key={version}
    aria-current={selected === version} tabIndex={selected === version ? 0 : -1}
    onClick={() => onSelect(version)} onKeyDown={keys}
  >
    <b>v{version}</b>
    {version === pinned ? <span>{t('latest')}</span> : date && <span>{labels(date).day}</span>}
  </button>;

  return <aside className="rn-index" ref={aside}>
    <div className="rn-index-head">
      <h2 id="release-notes-title">{t('title')}</h2>
      <Tip label={t('github')} position="bottom">
        <button type="button" className="rn-github" aria-label={t('github')} onClick={() => onLink(MYAGENTS_RELEASES_URL)}>
          GitHub<ArrowUpRightIcon size={13} />
        </button>
      </Tip>
    </div>
    {pin && <div className="rn-pinned">{button(pin)}</div>}
    <div className="rn-years">
      {rest.map((row, i) => <Fragment key={row.version}>
        {row.date && row.date.slice(0, 7) !== rest[i - 1]?.date?.slice(0, 7) &&
          <div className="rn-month">{labels(row.date).month}</div>}
        {button(row)}
      </Fragment>)}
    </div>
    {!!rows.length && <div className="rn-picker" onKeyDown={event => {
      if (event.key === 'Tab' && event.currentTarget.querySelector('[aria-expanded="true"]')) {
        event.currentTarget.querySelector<HTMLButtonElement>('button')?.click();
      } else if (event.target instanceof HTMLButtonElement) keys(event);
    }}>
      <CustomSelect compact ariaLabel={t('pick')} value={selected} onChange={onSelect} popoverMinWidth={176}
        options={rows.map(({ version }) => ({
          value: version,
          label: 'v' + version + (version === pinned ? ' · ' + t('latest') : version === currentVersion ? ' · ' + t('here') : ''),
        }))}
      />
    </div>}
    {current && <div className="rn-current">{current}</div>}
  </aside>;
});
