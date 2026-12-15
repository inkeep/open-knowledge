import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ShellWindowKind } from '../router-context';

export function shellWindowKindOf(bridge: OkDesktopBridge): ShellWindowKind {
  const kind = bridge.windowKind;
  if (kind === 'terminal') throw new Error('A terminal window runs no shell routes.');
  return kind;
}
