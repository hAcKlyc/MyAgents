// PanelChrome — shared chrome primitives that keep the three task-center
// surfaces (DispatchTaskDialog · TaskDetailOverlay header · TaskEditPanel)
// pixel-aligned. The lifecycle "create → preview → edit" is one continuous
// object touched by the same user — section headers, footers, gaps, toggles
// must look identical or the user perceives them as different things.
//
// Hierarchy (intentional, not arbitrary):
//   PanelHeader  — 18px semibold              ← modal / panel root
//   FormSection  — 14px semibold              ← section grouping inside body
//   field label  — 14px (text-sm) medium                ← single field
//

import { dismissTopmost } from '@/utils/closeLayer';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon } from '@/components/icons';

type IconType = React.ComponentType<{ className?: string }>;

// Matches the desktop Agent settings surface. The two columns scroll
// independently on desktop and form one continuous document on narrow views.
export const TASK_PANEL = 'relative flex h-[min(90dvh,48rem)] w-[min(94vw,62rem)] flex-col overflow-hidden rounded-2xl bg-[var(--paper-elevated)] shadow-2xl max-sm:h-[96dvh]';

export function TaskFormColumns({ children, settings }: {
  children: React.ReactNode;
  settings: React.ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain min-[980px]:flex-row min-[980px]:overflow-hidden">
      <div className="min-w-0 shrink-0 space-y-5 px-7 py-6 max-sm:px-4 min-[980px]:flex-1 min-[980px]:overflow-y-auto">
        {children}
      </div>
      <aside className="min-w-0 shrink-0 space-y-5 border-[var(--line-subtle)] bg-[var(--paper)] p-5 min-[980px]:w-[320px] min-[980px]:overflow-y-auto min-[980px]:border-l max-[980px]:border-t">
        {settings}
      </aside>
    </div>
  );
}

/** Subtle line — preferred for in-body dividers. The heavier `--line` is
 *  reserved for body↔footer / header↔body boundaries. */
export const SECTION_DIVIDER = 'border-t border-[var(--line-subtle)]';

// ─────────────────────────────────────────────────────────────────────────
// PanelHeader
// ─────────────────────────────────────────────────────────────────────────

interface PanelHeaderProps {
  icon?: IconType;
  title: React.ReactNode;
  /** Subtitle / description rendered under the title. */
  subtitle?: React.ReactNode;
  /** Trailing slot, sits left of the close button (e.g. status badge row). */
  trailing?: React.ReactNode;
  /** Slot rendered to the LEFT of the title (status badge, origin chip).
   *  Kept on the same flex row as the title so the row reads as one unit. */
  leading?: React.ReactNode;
  onClose: () => void;
  /** Override close-button title (e.g. "关闭 (Cmd+W)"). */
  closeTitle?: string;
}

/** Modal / panel header. 18px semibold title — one notch larger than
 *  section h3s (14px) so the visual hierarchy "panel > section > field"
 *  is unambiguous on first glance. */
export function PanelHeader({
  icon: Icon,
  title,
  subtitle,
  trailing,
  leading,
  onClose,
  closeTitle,
}: PanelHeaderProps) {
  const { t } = useTranslation('task');
  return (
    <div className="flex min-h-[66px] shrink-0 items-center gap-3 border-b border-[var(--line-subtle)] px-7 py-3 max-sm:px-4">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {Icon && <Icon className="h-[18px] w-[18px] shrink-0 text-[var(--accent)]" />}
          {leading}
          <h2 className="min-w-0 truncate text-lg font-semibold leading-snug text-[var(--ink)]">
            {title}
          </h2>
        </div>
        {subtitle && (
          <div className="mt-1 text-xs text-[var(--ink-muted)]">{subtitle}</div>
        )}
      </div>
      {trailing}
      <button
        type="button"
        onClick={onClose}
        title={closeTitle ?? t('common.close')}
        className="shrink-0 rounded-[var(--radius-md)] p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
      >
        <CloseIcon className="h-4 w-4" />
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// FormSection
// ─────────────────────────────────────────────────────────────────────────

interface FormSectionProps {
  icon?: IconType;
  title: React.ReactNode;
  /** Tiny inline hint after the title, e.g. "（可选）". */
  hint?: React.ReactNode;
  /** Right-aligned slot in the header row (e.g. inline action button). */
  action?: React.ReactNode;
  children: React.ReactNode;
  /** Optional className on the outer <section>. */
  className?: string;
}

/** Standard task-center section. 14px semibold title, optional accent icon,
 *  no inner indent — section padding is owned by the panel body. */
export function FormSection({
  icon: Icon,
  title,
  hint,
  action,
  children,
  className,
}: FormSectionProps) {
  return (
    <section className={className}>
      <div className="mb-3 flex items-center gap-2">
        {Icon && <Icon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />}
        <h3 className="text-sm font-semibold text-[var(--ink)]">{title}</h3>
        {hint && (
          <span className="text-xs font-normal text-[var(--ink-muted)]/80">
            {hint}
          </span>
        )}
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// PanelFooter
// ─────────────────────────────────────────────────────────────────────────

interface PanelFooterProps {
  /** When set, rendered on the left of the footer in error styling. */
  error?: string | null;
  hint?: string;
  onCancel: () => void;
  onSubmit: () => void;
  busy?: boolean;
  /** Disable the primary action without entering busy state. */
  disabled?: boolean;
  cancelLabel?: string;
  submitLabel: string;
  /** Secondary slot rendered between cancel and primary (rare). */
  extra?: React.ReactNode;
}

/** Standard footer. Error left, cancel + primary right. Primary button is
 *  the dispatch-dialog size (`px-5 py-2`) so create/edit feel continuous. */
export function PanelFooter({
  error,
  hint,
  onCancel,
  onSubmit,
  busy = false,
  disabled = false,
  cancelLabel,
  submitLabel,
  extra,
}: PanelFooterProps) {
  const { t } = useTranslation('task');
  const blocked = busy || disabled;
  return (
    <div className="flex shrink-0 items-center justify-between border-t border-[var(--line-subtle)] px-7 py-4 max-sm:px-4">
      {error ? (
        <p role="alert" className="min-w-0 max-h-20 overflow-y-auto break-words pr-3 text-xs text-[var(--error)]">
          {error}
        </p>
      ) : (
        <span role="status" className="min-w-0 pr-2 text-xs text-[var(--ink-muted)]">{hint}</span>
      )}
      <div className="flex shrink-0 items-center gap-2">
        {extra}
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-[var(--radius-md)] px-4 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {cancelLabel ?? t('common.cancel')}
        </button>
        <button
          type="button"
          onClick={onSubmit}
          disabled={blocked}
          className="rounded-full bg-[var(--button-primary-bg)] px-5 py-2 text-sm font-medium text-[var(--button-primary-text)] transition hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Keyboard
// ─────────────────────────────────────────────────────────────────────────

/** Esc closes / Cmd|Ctrl+Enter submits. Exempts the input being focused
 *  via IME composition (composing CJK should not trigger submit). */
export function usePanelKeys(opts: {
  zIndex: number;
  onClose?: () => void;
  onSubmit?: () => void;
  /** When true, Cmd/Ctrl+Enter is ignored. */
  disabled?: boolean;
}): void {
  const { onClose, onSubmit, disabled } = opts;
  const isTopmost = useCloseLayer(() => {
    onClose?.();
    return true;
  }, opts.zIndex, { deferNavigation: true });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposingEvent(e) || (e.key !== 'Escape' && e.key !== 'Enter') || !isTopmost()) return;
      if (e.key === 'Escape' && onClose && dismissTopmost()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (
        !disabled &&
        onSubmit &&
        e.key === 'Enter' &&
        (e.metaKey || e.ctrlKey)
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onSubmit();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose, onSubmit, disabled, isTopmost]);
}

// ─────────────────────────────────────────────────────────────────────────
// Toggle (DESIGN.md §5.6)
// ─────────────────────────────────────────────────────────────────────────

interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel?: string;
  disabled?: boolean;
}

/** Canonical toggle switch — 44×24 capsule, 20px white slider, accent on.
 *  Single source of truth so we don't ship two mildly different switches
 *  in the same flow (the prior NotificationConfigEditor / controls.tsx
 *  divergence). Imported by both task-center and dispatch flows. */
export function Toggle({ checked, onChange, ariaLabel, disabled }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
      } ${disabled ? '' : 'cursor-pointer'}`}
    >
      <span
        aria-hidden
        className={`inline-block h-5 w-5 rounded-full bg-[var(--toggle-thumb)] shadow transition-transform duration-150 ${
          checked ? 'translate-x-[22px]' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}
