// Same two-way choice for channel access, group activation and reply delivery.
export default function ChannelModeRow<T extends string>({ title, description, value, options, disabled, onChange }: {
  title: string;
  description: string;
  value: T;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="text-sm font-semibold text-[var(--ink)]">{title}</h3>
        <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">{description}</p>
      </div>
      <div role="group" aria-label={title} className="inline-flex max-w-full gap-0.5 rounded-lg bg-[var(--paper-inset)] p-0.5">
        {options.map(option => (
          <button
            key={option.value}
            type="button"
            aria-pressed={value === option.value}
            disabled={disabled || option.disabled}
            title={option.disabled ? description : undefined}
            onClick={() => onChange(option.value)}
            className="rounded-md px-3 py-1.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] aria-pressed:bg-[var(--paper-elevated)] aria-pressed:text-[var(--ink)] aria-pressed:shadow-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
