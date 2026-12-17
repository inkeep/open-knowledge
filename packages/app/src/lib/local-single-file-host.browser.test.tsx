import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { fetchApiConfig, readSharedApiConfig } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { readLocalSingleFileHost, useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { SingleFileModeProvider, useSingleFileMode } from '@/lib/single-file-mode';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  documentPath: 'trip-notes',
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function configBody(singleFile: boolean): Response {
  return Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile });
}

function serveConfig(answer: () => Response | Promise<Response>): { readonly asked: () => number } {
  let asked = 0;
  stubApiRoutes({
    '/v1/brains/local/bootstrap': async () => {
      asked += 1;
      return answer();
    },
  });
  return { asked: () => asked };
}

function holdConfig(): { readonly answer: (singleFile: boolean) => void } & ReturnType<
  typeof serveConfig
> {
  const held = Promise.withResolvers<Response>();
  const served = serveConfig(() => held.promise);
  return { ...served, answer: (singleFile) => held.resolve(configBody(singleFile)) };
}

function stubDesktopWindow(windowKind: 'lone-file' | 'main' | 'note'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind, config: {} },
  });
}

function HostProbe() {
  const host = useLocalSingleFileHost();
  const singleFile = useSingleFileMode();
  return (
    <output
      data-testid="host"
      data-host={host ?? 'none'}
      data-single-file={singleFile ? 'yes' : 'no'}
    />
  );
}

function renderProbe(fileAccess: FileAccess | null = null): void {
  render(
    <FileAccessContext value={fileAccess}>
      <SingleFileModeProvider>
        <HostProbe />
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
}

function shownHost(): string | null {
  return screen.getByTestId('host').getAttribute('data-host');
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope(getBrainScope());
});

describe('local single-file host in a desktop window', () => {
  test('a lone-file window is the desktop host from the first render, for React and editor readers, without asking the server', () => {
    const config = serveConfig(() => configBody(true));
    stubDesktopWindow('lone-file');

    expect(readLocalSingleFileHost()).toBe('desktop');
    renderProbe();

    expect(shownHost()).toBe('desktop');
    expect(readLocalSingleFileHost()).toBe('desktop');
    expect(config.asked()).toBe(0);
  });

  test.each(['main', 'note'] as const)('a %s brain window is no single-file host', (windowKind) => {
    serveConfig(() => configBody(true));
    stubDesktopWindow(windowKind);

    renderProbe();

    expect(screen.getByTestId('host').getAttribute('data-single-file')).toBe('no');
    expect(shownHost()).toBe('none');
    expect(readLocalSingleFileHost()).toBeNull();
  });
});

describe('local single-file host in a browser session', () => {
  test('the browser host appears for React and editor readers once /v1/brains/local/bootstrap answers singleFile, not before', async () => {
    const config = holdConfig();

    renderProbe();
    await waitFor(() => expect(config.asked()).toBe(1));
    expect(shownHost()).toBe('none');
    expect(readLocalSingleFileHost()).toBeNull();

    config.answer(true);

    await waitFor(() => expect(shownHost()).toBe('browser'));
    expect(readLocalSingleFileHost()).toBe('browser');
  });

  test('the browser host appears when a retried /v1/brains/local/bootstrap read answers singleFile after the opening read failed', async () => {
    let answers = 0;
    serveConfig(() => {
      answers += 1;
      return answers === 1 ? new Response('down', { status: 500 }) : configBody(true);
    });

    renderProbe();
    await waitFor(() => expect(answers).toBe(1));
    await expect(fetchApiConfig()).resolves.toMatchObject({
      status: 'ok',
      config: { singleFile: true },
    });

    await waitFor(() => expect(shownHost()).toBe('browser'));
    expect(readLocalSingleFileHost()).toBe('browser');
    expect(screen.getByTestId('host').getAttribute('data-single-file')).toBe('yes');
  });

  test('a browser brain session stays no single-file host after /v1/brains/local/bootstrap answers', async () => {
    serveConfig(() => configBody(false));

    renderProbe();
    const answered = await readSharedApiConfig();

    expect(answered).toMatchObject({ status: 'ok', config: { singleFile: false } });
    expect(shownHost()).toBe('none');
    expect(readLocalSingleFileHost()).toBeNull();
  });
});

describe('local single-file host in a Cloud file share', () => {
  test('a Cloud file share is single-file mode but no local single-file host', async () => {
    const config = serveConfig(() => configBody(true));

    renderProbe(SHARED_FILE);

    expect(screen.getByTestId('host').getAttribute('data-single-file')).toBe('yes');
    expect(shownHost()).toBe('none');
    expect(readLocalSingleFileHost()).toBeNull();
    expect(config.asked()).toBe(0);
  });
});
