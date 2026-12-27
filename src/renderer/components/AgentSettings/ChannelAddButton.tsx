import type { ComponentProps, ReactNode } from 'react';
import { PlusIcon } from '@/components/icons';

export function ChannelActionButton({ children, icon, ...props }: Omit<ComponentProps<'button'>, 'type' | 'className'> & { icon: ReactNode }) {
  return (
    <button
      {...props}
      type="button"
      className="flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-sm font-medium text-[var(--ink-secondary)] shadow-xs transition-colors hover:bg-[var(--hover-bg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
    >
      {icon}
      {children}
    </button>
  );
}

export default function ChannelAddButton(props: Omit<ComponentProps<'button'>, 'type' | 'className'>) {
  return <ChannelActionButton {...props} icon={<PlusIcon className="size-3.5" />} />;
}
