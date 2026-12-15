import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';

import { restartDisruptionWarning } from '@/lib/install-server-drift-listener';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { OutdatedServerRestart } from './OutdatedServerRestart';

const RESTART_LABEL = "Restart with this app's version";

function desktopLocalBridge() {
  let finish: (outcome: OkServerRestartOutcome) => void = () => {};
  const restartServer = vi.fn((_brainPath: string) => {
    const { promise, resolve } = Promise.withResolvers<OkServerRestartOutcome>();
    finish = resolve;
    return promise;
  });
  const bridge = {
    config: { projectKind: 'local', projectPath: '/projects/current' },
    restartServer,
    onServerRestarted: () => () => {},
  } as unknown as OkDesktopBridge;
  return {
    bridge,
    restartServer,
    finish: (outcome: OkServerRestartOutcome) => finish(outcome),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('the restart button carries the disruption warning as its accessible description', () => {
  const { bridge } = desktopLocalBridge();
  render(<OutdatedServerRestart bridge={bridge} />);

  const restart = screen.getByRole('button', {
    name: RESTART_LABEL,
    description: restartDisruptionWarning(),
  });

  expect(restartDisruptionWarning()).toContain('OpenKnowledge MCP connection');
  expect(restart).not.toBeNull();
});
