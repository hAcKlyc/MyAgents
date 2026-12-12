import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon, CloseIcon, GripIcon, LockIcon } from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { DEFAULT_NAV_ORDER, moveNavItem, type NavId } from '@/utils/globalSidebarPreference';

export interface NavItem {
  label: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  available?: boolean;
  open: () => void;
}

interface Props {
  order: NavId[];
  items: Record<NavId, NavItem>;
  onChange: (order: NavId[]) => void;
  onClose: () => void;
  onSave: () => boolean;
}

export function SidebarOrderDialog({ order, items, onChange, onClose, onSave }: Props) {
  const { t } = useTranslation('app');
  const [failed, setFailed] = useState(false);
  const [drag, setDrag] = useState<{ id: NavId; initial: NavId[]; pointer: number } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const visible = order.filter(id => items[id].available !== false);
  const move = (id: NavId, to: number) => {
    onChange(moveNavItem(order, visible, visible.indexOf(id), to));
    requestAnimationFrame(() => {
      const row = list.current?.querySelector<HTMLElement>('[data-entry="' + id + '"]');
      if (!drag) row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    });
  };
  const cancelDrag = () => {
    if (drag) onChange(drag.initial);
    setDrag(null);
  };
  useCloseLayer(() => {
    if (drag) cancelDrag();
    else onClose();
    return true;
  }, 230, { deferNavigation: true });
  useEffect(() => { list.current?.querySelector<HTMLElement>('[data-entry]')?.focus(); }, []);
  return (
    <OverlayBackdrop portal className="z-[230] p-4" onClose={onClose}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="sidebar-order-title"
        className="glass-panel flex max-h-full w-full max-w-[416px] flex-col overflow-hidden text-sm text-[var(--ink)]"
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (drag) cancelDrag(); else onClose();
            return;
          }
          if (e.key !== 'Tab') return;
          const stops = panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]');
          if (!stops?.length) return;
          const first = stops[0], last = stops[stops.length - 1];
          if (e.shiftKey ? e.target === first : e.target === last) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          }
        }}>
        <div className="shrink-0 px-6 pb-3 pt-5">
          <div className="flex items-center justify-between">
            <h2 id="sidebar-order-title" className="text-lg font-semibold">{t('globalSidebar.customize')}</h2>
            <button onClick={onClose} className="rounded-md p-1.5 hover:bg-[var(--hover-bg)]" aria-label={t('globalSidebar.cancel')}><CloseIcon className="size-4" /></button>
          </div>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">{t('globalSidebar.orderHint')}</p>
        </div>
        <div className="min-h-0 overflow-y-auto px-4">
          <div className="flex h-10 items-center gap-2 px-2 text-[var(--ink-muted)]">
            <LockIcon className="size-4" />{t('globalSidebar.newChat')}
          </div>
          <div ref={list} onPointerMove={event => {
            if (!drag || event.pointerId !== drag.pointer) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const index = Math.floor((event.clientY - rect.top) * visible.length / rect.height);
            const to = Math.max(0, Math.min(index, visible.length - 1));
            if (visible[to] !== drag.id) move(drag.id, to);
          }} onPointerCancel={cancelDrag} onPointerUp={() => setDrag(null)}>
            {visible.map((id, index) => {
              const { icon, label } = items[id];
              return <div key={id} data-entry={id} tabIndex={0}
                className={'group flex h-10 touch-none select-none items-center gap-2 rounded-lg px-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ' + (drag?.id === id ? 'cursor-grabbing bg-[var(--paper-inset)]' : 'cursor-grab hover:bg-[var(--hover-bg)]')}
                onKeyDown={event => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  move(id, index + (event.key === 'ArrowUp' ? -1 : 1));
                }}
                onPointerDown={event => {
                  if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button')) return;
                  event.preventDefault();
                  list.current?.setPointerCapture(event.pointerId);
                  event.currentTarget.focus({ preventScroll: true });
                  setDrag({ id, initial: order, pointer: event.pointerId });
                }}>
                <GripIcon className="size-4 text-[var(--ink-muted)]" />
                {id === 'more' ? <span className="flex flex-1 items-center gap-3 text-xs font-medium text-[var(--ink-muted)]">
                  <span className="h-px flex-1 bg-[var(--line)]" />{label}<span className="h-px flex-1 bg-[var(--line)]" />
                </span> : <>{icon}<span className="min-w-0 flex-1 truncate">{label}</span></>}
                <span className="flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                  {[-1, 1].map(delta => <button key={delta}
                    className="rounded-md p-1.5 hover:bg-[var(--paper)] disabled:opacity-25"
                    disabled={!visible[index + delta]}
                    aria-label={t(delta < 0 ? 'globalSidebar.upNav' : 'globalSidebar.downNav', { label })}
                    onClick={() => move(id, index + delta)}>
                    <ChevronDownIcon className={delta < 0 ? 'size-3.5 rotate-180' : 'size-3.5'} />
                  </button>)}
                </span>
              </div>;
            })}
          </div>
        </div>
        {failed && <p role="alert" className="px-6 pt-2 text-xs text-[var(--error)]">{t('globalSidebar.navFailure')}</p>}
        <div className="flex shrink-0 items-center gap-2 px-6 py-5">
          <button className="mr-auto text-[var(--ink-muted)] hover:text-[var(--ink)]" onClick={() => onChange([...DEFAULT_NAV_ORDER])}>{t('globalSidebar.resetNav')}</button>
          <button className="rounded-full px-4 py-1.5 hover:bg-[var(--hover-bg)]" onClick={onClose}>{t('globalSidebar.cancel')}</button>
          <button className="rounded-full bg-[var(--ink)] px-4 py-1.5 text-[var(--paper)]" onClick={() => { if (!onSave()) setFailed(true); }}>{t('globalSidebar.navSave')}</button>
        </div>
      </div>
    </OverlayBackdrop>
  );
}
