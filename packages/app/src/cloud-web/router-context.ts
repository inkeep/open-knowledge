import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { Clients } from '@/lib/data/clients/clients';

export type ShellWindowKind = Exclude<OkDesktopWindowKind, 'terminal'>;

export interface ShellRouterContext {
  readonly clients: Clients;
  readonly windowKind?: ShellWindowKind;
}
