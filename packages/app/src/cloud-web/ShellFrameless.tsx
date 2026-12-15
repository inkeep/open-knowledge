import type { ReactNode } from 'react';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellDirection } from './ShellDirection';

export function ShellFrameless({ children }: { children: ReactNode }) {
  return (
    <ShellDirection>
      <ShellCachedLanguage />
      <div className="flex h-dvh flex-col bg-desk pt-2">{children}</div>
    </ShellDirection>
  );
}
