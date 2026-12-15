import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((out, part, index) => `${out}${part}${values[index] ?? ''}`, ''),
  }),
}));

// biome-ignore lint/suspicious/noExplicitAny: captured mock-component props, asserted structurally
let lastPanelProps: Record<string, any> | null = null;
const mockPanelModule = () => ({
  // biome-ignore lint/suspicious/noExplicitAny: test stub
  TerminalPanel: (props: any) => {
    lastPanelProps = props;
    return <span data-testid="terminal-panel" />;
  },
});
vi.doMock('./TerminalPanel', mockPanelModule);

const { TerminalGate } = await import('./TerminalGate');

const bridge = {} as OkDesktopBridge;

describe('TerminalGate', () => {
  beforeEach(() => {
    lastPanelProps = null;
  });
  afterEach(() => {
    cleanup();
    vi.doMock('./TerminalPanel', mockPanelModule);
    vi.resetModules();
  });

  test('forwards onClose, onTitleChange, launch, onPtyId, and adoptPtyId to the mounted terminal panel', async () => {
    const onClose = vi.fn(() => {});
    const onTitleChange = vi.fn((_title: string) => {});
    const onPtyId = vi.fn((_ptyId: string | null) => {});
    const launch = { prompt: 'work on docs/notes', nonce: 1 };
    render(
      <TerminalGate
        bridge={bridge}
        onClose={onClose}
        onTitleChange={onTitleChange}
        launch={launch}
        onPtyId={onPtyId}
        adoptPtyId="pty-survivor"
      />,
    );
    await screen.findByTestId('terminal-panel');
    expect(lastPanelProps?.onClose).toBe(onClose);
    expect(lastPanelProps?.onTitleChange).toBe(onTitleChange);
    expect(lastPanelProps?.launch).toBe(launch);
    expect(lastPanelProps?.onPtyId).toBe(onPtyId);
    expect(lastPanelProps?.adoptPtyId).toBe('pty-survivor');
  });

  test('the lazy-chunk Suspense fallback shows the same starting notice (PRD-8313)', async () => {
    vi.resetModules();
    const { promise: panelGate, resolve: releasePanel } = Promise.withResolvers<void>();
    vi.doMock('./TerminalPanel', async () => {
      await panelGate;
      return { TerminalPanel: () => <span data-testid="terminal-panel" /> };
    });
    const { TerminalGate: FreshGate } = await import('./TerminalGate');

    render(<FreshGate bridge={bridge} />);

    expect(screen.getByTestId('terminal-starting-notice')).toBeTruthy();
    expect(screen.queryByTestId('terminal-panel')).toBeNull();

    releasePanel();
    expect(await screen.findByTestId('terminal-panel')).toBeTruthy();
    expect(screen.queryByTestId('terminal-starting-notice')).toBeNull();
  });
});

interface TerminalFallbackReading {
  readonly text: string;
  readonly reloadButtons: number;
}

const TERMINAL_CHUNK_FAILURES = {
  chromium: () =>
    new TypeError(
      'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/TerminalPanel-Dk1s9QzA.js',
    ),
  webkit: () => new TypeError('Importing a module script failed.'),
  webkitSpaFallbackHtml: () => new TypeError("'text/html' is not a valid JavaScript MIME type."),
} as const;

const TERMINAL_GENERIC_CRASH = new TypeError(
  "Cannot read properties of undefined (reading 'writeln')",
);

const TERMINAL_NETWORK_FAILURE = new TypeError('Failed to fetch');

async function readTerminalFallback(error: Error): Promise<TerminalFallbackReading> {
  vi.resetModules();
  vi.doMock('@/lib/lazy-with-preload', async () => {
    const actual =
      await vi.importActual<typeof import('@/lib/lazy-with-preload')>('@/lib/lazy-with-preload');
    return { lazyWithPreload: () => actual.lazyWithPreload(() => Promise.reject(error)) };
  });
  const { TerminalGate: FreshGate } = await import('./TerminalGate');

  render(<FreshGate bridge={bridge} />);
  const alert = await screen.findByRole('alert', { name: 'Terminal failed to load' });
  const reading: TerminalFallbackReading = {
    text: alert.textContent ?? '',
    reloadButtons: screen.queryAllByRole('button', { name: /reload/i }).length,
  };
  cleanup();
  vi.doUnmock('@/lib/lazy-with-preload');
  return reading;
}

describe('TerminalGate fallback for a rejected panel chunk', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
    vi.doUnmock('@/lib/lazy-with-preload');
    vi.doMock('./TerminalPanel', mockPanelModule);
    vi.resetModules();
  });

  test('a rejected panel chunk reads differently from an ordinary panel crash, and offers a reload', async () => {
    const generic = await readTerminalFallback(TERMINAL_GENERIC_CRASH);
    const chunk = await readTerminalFallback(TERMINAL_CHUNK_FAILURES.chromium());

    expect(generic.text.length).toBeGreaterThan(0);
    expect(chunk.text).not.toBe(generic.text);
    expect(chunk.reloadButtons).toBe(1);
    expect(generic.reloadButtons).toBe(1);
  });

  test('a bare "Failed to fetch" network failure keeps the ordinary-crash explanation', async () => {
    const generic = await readTerminalFallback(TERMINAL_GENERIC_CRASH);
    const bare = await readTerminalFallback(TERMINAL_NETWORK_FAILURE);

    expect(generic.text.length).toBeGreaterThan(0);
    expect(bare.text).toBe(generic.text);
    expect(bare.reloadButtons).toBe(1);
  });

  test('the WebKit "Importing a module script failed." panel chunk gets the same explanation', async () => {
    const generic = await readTerminalFallback(TERMINAL_GENERIC_CRASH);
    const chunk = await readTerminalFallback(TERMINAL_CHUNK_FAILURES.chromium());
    const webkit = await readTerminalFallback(TERMINAL_CHUNK_FAILURES.webkit());

    expect(webkit.text).not.toBe(generic.text);
    expect(webkit.text).toBe(chunk.text);
    expect(webkit.reloadButtons).toBe(1);
  });

  test('the WebKit SPA-fallback MIME panel chunk gets the same explanation', async () => {
    const generic = await readTerminalFallback(TERMINAL_GENERIC_CRASH);
    const chunk = await readTerminalFallback(TERMINAL_CHUNK_FAILURES.chromium());
    const mime = await readTerminalFallback(TERMINAL_CHUNK_FAILURES.webkitSpaFallbackHtml());

    expect(mime.text).not.toBe(generic.text);
    expect(mime.text).toBe(chunk.text);
    expect(mime.reloadButtons).toBe(1);
  });
});
