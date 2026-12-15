import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { dispatchAssetClick } from './dispatcher.ts';
import { AssetViewerRegistry, assetViewerRegistry } from './registry.ts';
import type { AssetClickContext } from './types.ts';

function bridgeWith(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  return { shell } as unknown as NonNullable<typeof window.okDesktop>;
}

function localBrainBridge(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
  return bridgeWith(shell);
}

function cloudBrainBridge(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer('https://app.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'wsp_atlas',
      brainId:
        parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
  return bridgeWith(shell);
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

function ctx(overrides: Partial<AssetClickContext> = {}): AssetClickContext {
  return {
    url: './meeting.pdf',
    brainRelPath: 'notes/meeting.pdf',
    ext: 'pdf',
    title: 'meeting.pdf',
    forceOsDelegation: false,
    ...overrides,
  };
}

describe('dispatchAssetClick', () => {
  beforeEach(() => {
    assetViewerRegistry.clearForTests();
  });

  test('empty registry + no desktop bridge → web fallback fires with url', async () => {
    const openUrl = vi.fn((_: string) => {});
    await dispatchAssetClick(ctx({ url: './meeting.pdf' }), {
      desktopBridge: undefined,
      openUrl,
    });
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith('./meeting.pdf');
  });

  test('registered viewer for ext fires with the context', async () => {
    const openUrl = vi.fn((_: string) => {});
    const viewer = { exts: ['pdf'] as const, render: vi.fn(() => {}) };
    const r = new AssetViewerRegistry();
    r.register(viewer);

    const context = ctx();
    await dispatchAssetClick(context, { registry: r, desktopBridge: undefined, openUrl });

    expect(viewer.render).toHaveBeenCalledTimes(1);
    expect(viewer.render).toHaveBeenCalledWith(context);
    expect(openUrl).not.toHaveBeenCalled();
  });

  test('Cmd/Ctrl+click bypasses a registered viewer (D-A6)', async () => {
    const openUrl = vi.fn((_: string) => {});
    const viewer = { exts: ['pdf'] as const, render: vi.fn(() => {}) };
    const r = new AssetViewerRegistry();
    r.register(viewer);

    await dispatchAssetClick(ctx({ forceOsDelegation: true }), {
      registry: r,
      desktopBridge: undefined,
      openUrl,
    });

    expect(viewer.render).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledTimes(1);
  });

  test('desktop bridge present → openAsset fires with brainRelPath', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const openUrl = vi.fn((_: string) => {});
    const desktopBridge = localBrainBridge({ openAsset });

    await dispatchAssetClick(ctx({ brainRelPath: 'notes/meeting.pdf' }), {
      desktopBridge,
      openUrl,
    });

    expect(openAsset).toHaveBeenCalledTimes(1);
    expect(openAsset).toHaveBeenCalledWith('notes/meeting.pdf');
    expect(openUrl).not.toHaveBeenCalled();
  });

  test('Cmd+click with desktop bridge present → openAsset still fires (Cmd only skips registry)', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const viewer = { exts: ['pdf'] as const, render: vi.fn(() => {}) };
    const r = new AssetViewerRegistry();
    r.register(viewer);
    const desktopBridge = localBrainBridge({ openAsset });

    await dispatchAssetClick(ctx({ forceOsDelegation: true }), {
      registry: r,
      desktopBridge,
    });

    expect(viewer.render).not.toHaveBeenCalled();
    expect(openAsset).toHaveBeenCalledTimes(1);
  });

  test('extension-blocked refusal reveals the asset in the file manager (no web fallback)', async () => {
    const openAsset = vi.fn(
      async (_: string) => ({ ok: false, reason: 'extension-blocked' }) as const,
    );
    const revealAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const openUrl = vi.fn((_: string) => {});
    const desktopBridge = localBrainBridge({ openAsset, revealAsset });

    await dispatchAssetClick(ctx({ ext: 'html', brainRelPath: 'fishing-log/trip-viewer.html' }), {
      desktopBridge,
      openUrl,
    });

    expect(openAsset).toHaveBeenCalledTimes(1);
    expect(revealAsset).toHaveBeenCalledTimes(1);
    expect(revealAsset).toHaveBeenCalledWith('fishing-log/trip-viewer.html');
    expect(openUrl).not.toHaveBeenCalled();
  });

  test('not-a-file refusal (a directory or app bundle) reveals it instead of opening', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: false, reason: 'not-a-file' }) as const);
    const revealAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const openUrl = vi.fn((_: string) => {});
    const desktopBridge = localBrainBridge({ openAsset, revealAsset });

    await dispatchAssetClick(ctx({ ext: 'app', brainRelPath: 'tools/Calculator.app' }), {
      desktopBridge,
      openUrl,
    });

    expect(revealAsset).toHaveBeenCalledWith('tools/Calculator.app');
    expect(openUrl).not.toHaveBeenCalled();
  });

  test('a refusal reason unknown to this renderer is logged, not thrown', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: false, reason: 'quarantined' }) as const);
    const revealAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const desktopBridge = localBrainBridge({ openAsset, revealAsset });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await dispatchAssetClick(ctx(), { desktopBridge });
      expect(revealAsset).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[asset-dispatch] openAsset refused:',
        'quarantined',
        expect.objectContaining({ brainRelPath: 'notes/meeting.pdf' }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('non-blocked refusal (resolve-error) is logged, does not reveal or fall through to web', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: false, reason: 'resolve-error' }) as const);
    const revealAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const openUrl = vi.fn((_: string) => {});
    const desktopBridge = localBrainBridge({ openAsset, revealAsset });

    const consoleWarn = vi.fn((..._args: unknown[]) => {});
    const origWarn = console.warn;
    console.warn = consoleWarn as unknown as typeof console.warn;
    try {
      await dispatchAssetClick(ctx({ ext: 'pdf', brainRelPath: 'notes/meeting.pdf' }), {
        desktopBridge,
        openUrl,
      });
    } finally {
      console.warn = origWarn;
    }

    expect(openAsset).toHaveBeenCalledTimes(1);
    expect(revealAsset).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalled();
  });

  test('dispatcher uses the module-level singleton registry when no deps passed', async () => {
    const viewer = { exts: ['pdf'] as const, render: vi.fn(() => {}) };
    assetViewerRegistry.register(viewer);

    const openUrl = vi.fn((_: string) => {});
    await dispatchAssetClick(ctx(), { desktopBridge: undefined, openUrl });

    expect(viewer.render).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();
  });
});

describe('dispatchAssetClick without a local filesystem', () => {
  beforeEach(() => {
    assetViewerRegistry.clearForTests();
  });

  test('an injected cloud bridge reads its own capability instead of assuming a local disk, and saves a file it cannot show instead of opening it in a browser tab', async () => {
    const openAsset = vi.fn(async () => ({ ok: true }) as never);
    const openUrl = vi.fn((_: string) => {});
    const download = vi.fn((_url: string, _fileName: string, _path: string) => {});
    await dispatchAssetClick(ctx({ url: './meeting.pdf' }), {
      desktopBridge: cloudBrainBridge({ openAsset }),
      openUrl,
      download,
    });

    expect({
      openedByTheOs: openAsset.mock.calls,
      openedInATab: openUrl.mock.calls,
      saved: download.mock.calls,
    }).toEqual({
      openedByTheOs: [],
      openedInATab: [],
      saved: [['./meeting.pdf', 'meeting.pdf', 'notes/meeting.pdf']],
    });
  });

  test('an injected bridge with a local workspace still delegates to the OS handler', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    const openUrl = vi.fn((_: string) => {});
    await dispatchAssetClick(ctx(), { desktopBridge: localBrainBridge({ openAsset }), openUrl });

    expect(openAsset).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  test('a cloud desktop window saves an executable file in the app, never through the OS blocklist path or a browser tab', async () => {
    const openAsset = vi.fn(async () => ({ ok: false, reason: 'extension-blocked' }) as never);
    const revealAsset = vi.fn(async () => ({ ok: true }) as never);
    const openUrl = vi.fn((_: string) => {});
    const download = vi.fn((_url: string, _fileName: string, _path: string) => {});
    await dispatchAssetClick(
      ctx({ url: '/p/acme/tools/setup.exe', brainRelPath: 'tools/setup.exe', ext: 'exe' }),
      {
        desktopBridge: cloudBrainBridge({ openAsset, revealAsset }),
        openUrl,
        download,
      },
    );

    expect(openAsset).not.toHaveBeenCalled();
    expect(revealAsset).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith(
      '/p/acme/tools/setup.exe',
      'setup.exe',
      'tools/setup.exe',
    );
  });

  test('a cloud window falls through to the web fallback instead of the OS handler', async () => {
    const openAsset = vi.fn(async () => ({ ok: true }) as never);
    const openUrl = vi.fn((_: string) => {});
    await dispatchAssetClick(ctx({ url: './meeting.pdf' }), {
      desktopBridge: bridgeWith({ openAsset }),
      localFs: false,
      openUrl,
    });

    expect(openAsset).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith('./meeting.pdf');
  });
});

describe('dispatchAssetClick on an inline text file over the text-viewer cap', () => {
  const OVER_CAP = ASSET_TEXT_MAX_BYTES + 1;
  const BIG_JSON = ctx({
    url: '/v1/brains/p1/assets/download?path=data%2Fbig.json',
    brainRelPath: 'data/big.json',
    ext: 'json',
    title: 'Quarterly numbers',
    forceOsDelegation: true,
  });

  type Outcome =
    | { readonly kind: 'opened'; readonly url: string }
    | { readonly kind: 'downloaded'; readonly url: string; readonly fileName: string };

  async function outcomeOf(
    context: AssetClickContext,
    byteLength: number | undefined,
    desktopBridge?: typeof window.okDesktop,
  ): Promise<Outcome[]> {
    const outcomes: Outcome[] = [];
    await dispatchAssetClick(context, {
      desktopBridge,
      openUrl: (url) => outcomes.push({ kind: 'opened', url }),
      download: (url, fileName) => outcomes.push({ kind: 'downloaded', url, fileName }),
      assetByteLength: (path) => (path === context.brainRelPath ? byteLength : undefined),
    });
    return outcomes;
  }

  beforeEach(() => {
    assetViewerRegistry.clearForTests();
  });

  test('downloads it under its file name instead of opening it in a tab', async () => {
    expect(await outcomeOf(BIG_JSON, OVER_CAP)).toEqual([
      { kind: 'downloaded', url: BIG_JSON.url, fileName: 'big.json' },
    ]);
  });

  test('a toml or lock file over the cap downloads as well', async () => {
    const toml = { ...BIG_JSON, brainRelPath: 'cfg/app.toml', ext: 'toml', url: '/cfg/app.toml' };
    const lock = { ...BIG_JSON, brainRelPath: 'Cargo.lock', ext: 'lock', url: '/Cargo.lock' };
    expect([...(await outcomeOf(toml, OVER_CAP)), ...(await outcomeOf(lock, OVER_CAP))]).toEqual([
      { kind: 'downloaded', url: '/cfg/app.toml', fileName: 'app.toml' },
      { kind: 'downloaded', url: '/Cargo.lock', fileName: 'Cargo.lock' },
    ]);
  });

  test('at exactly the cap, or with no listed size, it opens as before', async () => {
    expect([
      ...(await outcomeOf(BIG_JSON, ASSET_TEXT_MAX_BYTES)),
      ...(await outcomeOf(BIG_JSON, undefined)),
    ]).toEqual([
      { kind: 'opened', url: BIG_JSON.url },
      { kind: 'opened', url: BIG_JSON.url },
    ]);
  });

  test('a large file of a type that is not inline text opens as before', async () => {
    const zip = { ...BIG_JSON, brainRelPath: 'data/big.zip', ext: 'zip', url: '/data/big.zip' };
    expect(await outcomeOf(zip, 50 * 1024 * 1024)).toEqual([
      { kind: 'opened', url: '/data/big.zip' },
    ]);
  });

  test('a new tab opening the in-app preview route is not turned into a download', async () => {
    const preview = { ...BIG_JSON, url: '#/__asset__/data/big.json' };
    expect(await outcomeOf(preview, OVER_CAP)).toEqual([
      { kind: 'opened', url: '#/__asset__/data/big.json' },
    ]);
  });

  test('a cloud desktop window downloads it too', async () => {
    expect(await outcomeOf(BIG_JSON, OVER_CAP, cloudBrainBridge({}))).toEqual([
      { kind: 'downloaded', url: BIG_JSON.url, fileName: 'big.json' },
    ]);
  });

  test('a desktop window over a local disk still hands it to the OS handler', async () => {
    const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
    expect(await outcomeOf(BIG_JSON, OVER_CAP, localBrainBridge({ openAsset }))).toEqual([]);
    expect(openAsset).toHaveBeenCalledWith('data/big.json');
  });
});
