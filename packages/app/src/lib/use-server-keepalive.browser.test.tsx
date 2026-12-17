import type { KeepaliveOptions } from '@inkeep/openknowledge-core/keepalive';
import { render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { type UseServerKeepaliveOptions, useServerKeepalive } from './use-server-keepalive';

function recordKeepalives(isElectronHost = false) {
  const sessions: { options: KeepaliveOptions; close: () => void }[] = [];
  const options: UseServerKeepaliveOptions = {
    startKeepalive: (options) => {
      const close = vi.fn();
      sessions.push({ options, close });
      return { close, isConnected: () => false };
    },
    isElectronHost: () => isElectronHost,
  };
  return { sessions, options };
}

function HookProbe({
  collabUrl,
  options,
}: {
  collabUrl: string | null;
  options: UseServerKeepaliveOptions;
}) {
  useServerKeepalive(collabUrl, options);
  return null;
}

describe('useServerKeepalive', () => {
  test('starts a single presence-invisible keepalive on mount (non-desktop)', async () => {
    const { sessions, options } = recordKeepalives();
    render(<HookProbe collabUrl="ws://localhost:5173/collab" options={options} />);

    expect(sessions).toHaveLength(1);
    const optionsOnStart = sessions[0].options;
    expect(optionsOnStart.connectionId).toBeUndefined();
    expect(optionsOnStart.displayName).toBeUndefined();
    expect(optionsOnStart.clientName).toBeUndefined();
    expect(optionsOnStart.colorSeed).toBeUndefined();
    expect(optionsOnStart.pid).toBeUndefined();
    expect(await optionsOnStart.resolveWsUrl(new AbortController().signal)).toBe(
      'ws://localhost:5173',
    );
  });

  test('waits for a resolved collabUrl before starting the keepalive', () => {
    const { sessions, options } = recordKeepalives();
    const { rerender } = render(<HookProbe collabUrl={null} options={options} />);
    expect(sessions).toHaveLength(0);

    rerender(<HookProbe collabUrl="ws://localhost:5173/collab" options={options} />);
    expect(sessions).toHaveLength(1);
  });

  test('skips the keepalive entirely inside an Electron host', () => {
    const { sessions, options } = recordKeepalives(true);
    render(<HookProbe collabUrl="ws://localhost:5173/collab" options={options} />);
    expect(sessions).toHaveLength(0);
  });

  test('closes the old keepalive and starts one for the changed collabUrl', async () => {
    const { sessions, options } = recordKeepalives();
    const { rerender } = render(
      <HookProbe collabUrl="ws://localhost:1111/collab" options={options} />,
    );
    const { signal } = new AbortController();

    expect(sessions).toHaveLength(1);
    expect(await sessions[0].options.resolveWsUrl(signal)).toBe('ws://localhost:1111');

    rerender(<HookProbe collabUrl="ws://localhost:2222/collab" options={options} />);
    expect(sessions).toHaveLength(2);
    expect(sessions[0].close).toHaveBeenCalledTimes(1);
    expect(sessions[1].close).not.toHaveBeenCalled();
    expect(await sessions[1].options.resolveWsUrl(signal)).toBe('ws://localhost:2222');
  });

  test('closes the keepalive on unmount', () => {
    const { sessions, options } = recordKeepalives();
    const { unmount } = render(
      <HookProbe collabUrl="ws://localhost:5173/collab" options={options} />,
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0].close).not.toHaveBeenCalled();
    unmount();
    expect(sessions[0].close).toHaveBeenCalledTimes(1);
  });
});
