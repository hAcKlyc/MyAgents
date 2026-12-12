import type { ComponentProps } from 'react';
import { PlusIcon } from '@/components/icons';

export default function ChannelAddButton({ children, ...props }: Omit<ComponentProps<'button'>, 'type' | 'className'>) {
  return (
    <button
      {...props}
      type="button"
      className="flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-sm font-medium text-[var(--ink-secondary)] shadow-xs transition-colors hover:bg-[var(--hover-bg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
    >
      <PlusIcon className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}
