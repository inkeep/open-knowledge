import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PreSyncDisconnectError, SyncTimeoutError } from '@/editor/sync-promise';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentErrorBoundary } from './DocumentErrorBoundary';

function ThrowRecoveryError({ error }: { error: Error }): never {
  throw error;
}

function openDesktopCloudWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: {},
      restartServer: vi.fn(async () => ({ ok: true as const })),
      bugReport: {
        create: () => Promise.reject(new Error('no report is made in this test')),
        send: () => Promise.resolve({ ok: true as const, reference: 'OK-TEST01' }),
      },
      shell: {
        showItemInFolder: () => Promise.resolve(),
        openExternal: () => Promise.resolve(),
      },
    },
  });
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-000000000001');
  if (server === undefined || brainId === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId,
    },
    name: 'Cloud brain',
  });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('desktop cloud shows offline copy without Restart server', () => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  openDesktopCloudWindow();
  renderWithI18n(
    <DocumentErrorBoundary activeDocName="offline" onRecycle={vi.fn()}>
      <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
    </DocumentErrorBoundary>,
  );
  expect(screen.getByRole('heading').textContent).toBe("Can't open document while offline");
  expect(screen.getByRole('alert').textContent).toContain(
    "isn't saved on this device yet. It opens automatically when you reconnect",
  );
  expect(screen.queryByRole('button', { name: 'Restart server' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Report this error' })).toBeNull();
});

test.each([
  new PreSyncDisconnectError('offline', 'none'),
  new SyncTimeoutError('offline', 10000, 'none'),
  new TypeError('Failed to fetch'),
])('cloud offline errors hide reporting and keep navigation: %s', (error) => {
  openDesktopCloudWindow();
  renderWithI18n(
    <DocumentErrorBoundary
      activeDocName="offline"
      previousDocName="notes"
      onNavigateBack={vi.fn()}
      onRecycle={vi.fn()}
    >
      <ThrowRecoveryError error={error} />
    </DocumentErrorBoundary>,
  );
  expect(screen.queryByRole('button', { name: 'Report this error' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Go back' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test.each([
  { error: new PreSyncDisconnectError('notes', 'none'), body: "isn't saved on this device yet" },
  { error: new SyncTimeoutError('notes', 30_000, 'none'), body: "isn't saved on this device yet" },
  {
    error: new PreSyncDisconnectError('notes', 'unusable'),
    body: "The copy saved on this device couldn't be opened",
  },
  {
    error: new SyncTimeoutError('notes', 30_000, 'unusable'),
    body: "The copy saved on this device couldn't be opened",
  },
])(
  'the cloud card body for $error.name with a $error.savedCopy saved copy says: $body',
  ({ error, body }) => {
    openDesktopCloudWindow();
    renderWithI18n(
      <DocumentErrorBoundary activeDocName="notes" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );

    expect(screen.getByRole('heading').textContent).toBe("Can't reach the cloud");
    const alert = screen.getByRole('alert').textContent ?? '';
    expect(alert).toContain(body);
    expect(alert).toContain('opens automatically when you reconnect');
    if (error.savedCopy === 'unusable') expect(alert).not.toContain("isn't saved on this device");
  },
);
