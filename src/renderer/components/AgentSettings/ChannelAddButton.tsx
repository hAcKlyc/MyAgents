import type { ComponentProps } from 'react';
import { PlusIcon } from '@/components/icons';

export default function ChannelAddButton({ children, ...props }: Omit<ComponentProps<'button'>, 'type' | 'className'>) {
  return (
    <button
      {...props}
      type="button"
      className="flex min-h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
    >
      <PlusIcon className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}
