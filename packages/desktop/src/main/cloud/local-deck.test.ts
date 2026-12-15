import { randomUUID } from 'node:crypto';
import { access, chmod, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  SlidePreviewError,
  type SlidePreviewSource,
} from '@inkeep/openknowledge-core/slides-preview';
import { expect, test, vi } from 'vitest';
import { PreviewManager, PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import type { SlidevProcess } from '../slidev-server.ts';
import { LocalSlidesRuntime, startLocalSlidev } from './local-deck.ts';

function source(assets: SlidePreviewSource['assets'] = []): SlidePreviewSource {
  return {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    seq: 0,
    name: storedDocumentPath('folder/deck.md'),
    content: '---\nslides: true\ntheme: default\n---\n# Local preview\n',
    assets,
  };
}

test('materializes only a private projection, updates assets and removes the owned workspace', async () => {
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const signal = vi.fn(async () => {
    alive = false;
    for (const exit of exits) exit(0);
  });
  const process: SlidevProcess = {
    pid: undefined,
    isAlive: () => alive,
    onExit: (exit) => {
      exits.push(exit);
    },
    signal,
  };
  let directory = '',
    entry = '';
  const asset = {
    path: '/assets/pixel.png',
    mediaType: 'image/png' as const,
    references: ['./pixel.png'],
    base64: Buffer.from('first image').toString('base64'),
  };
  const initial = source([asset]);
  initial.content += '\n![pixel](./pixel.png)\n';
  const original = initial.content;
  const runtime = await LocalSlidesRuntime.start(initial, async (file, root) => {
    entry = file;
    directory = root;
    return { port: 12345, process };
  });
  try {
    expect(initial.content).toBe(original);
    const projected = await readFile(entry, 'utf8');
    expect(projected).toContain('editor: false');
    expect(projected).toContain('mcp: false');
    expect(projected).toContain('# Local preview');
    expect(projected).toContain('![pixel](/folder/pixel.png)');
    expect(await readFile(join(directory, 'folder/pixel.png'), 'utf8')).toBe('first image');
    expect(await readFile(join(directory, 'public/folder/pixel.png'), 'utf8')).toBe('first image');
    await runtime.update({
      ...initial,
      seq: 1,
      content: original.replace('Local', 'Updated'),
      assets: [{ ...asset, base64: Buffer.from('second image').toString('base64') }],
    });
    expect(await readFile(entry, 'utf8')).toContain('# Updated preview');
    expect(await readFile(join(directory, 'folder/pixel.png'), 'utf8')).toBe('second image');
    await runtime.update({ ...initial, seq: 2, content: source().content, assets: [] });
    await expect(access(join(directory, 'folder/pixel.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await runtime.stop();
    await runtime.stop();
    expect(signal).toHaveBeenCalledTimes(1);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await runtime.stop();
  }
});

test('projects bare and reference-style image URLs without rewriting stored source or code examples', async () => {
  const initial = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['pixel.png'],
      base64: Buffer.from('pixel').toString('base64'),
    },
  ]);
  initial.content +=
    '\n![bare](pixel.png)\n\n![ref][picture]\n\n[picture]: pixel.png\n\n```md\n![example](pixel.png)\n```\n';
  let alive = true;
  let exited: (() => void) | undefined;
  const runtime = await LocalSlidesRuntime.start(initial, async (entry) => {
    const projected = await readFile(entry, 'utf8');
    expect(projected).toContain('![bare](/folder/pixel.png)');
    expect(projected).toContain('![ref](/folder/pixel.png)');
    expect(projected).toContain('```md\n![example](pixel.png)\n```');
    expect(initial.content).toContain('![bare](pixel.png)');
    return {
      port: 12345,
      process: {
        pid: undefined,
        isAlive: () => alive,
        onExit: (cb) => {
          exited = () => cb(0);
        },
        signal: async () => {
          alive = false;
          exited?.();
        },
      },
    };
  });
  await runtime.stop();
});

test('copies an AVIF image into the private workspace and starts the compiler', async () => {
  const avif = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypavif'), 0, 0, 0, 0]);
  const initial = source([
    {
      path: '/assets/photo.avif',
      mediaType: 'image/avif',
      references: ['./photo.avif'],
      base64: avif.toString('base64'),
    },
  ]);
  initial.content += '\n![photo](./photo.avif)\n';
  let alive = true;
  let exited: (() => void) | undefined;
  let directory = '',
    entry = '';
  const runtime = await LocalSlidesRuntime.start(initial, async (file, root) => {
    entry = file;
    directory = root;
    return {
      port: 12345,
      process: {
        pid: undefined,
        isAlive: () => alive,
        onExit: (callback) => {
          exited = () => callback(0);
        },
        signal: async () => {
          alive = false;
          exited?.();
        },
      },
    };
  });
  try {
    expect(await readFile(entry, 'utf8')).toContain('![photo](/folder/photo.avif)');
    expect(await readFile(join(directory, 'folder/photo.avif'))).toEqual(avif);
    expect(await readFile(join(directory, 'public/folder/photo.avif'))).toEqual(avif);
  } finally {
    await runtime.stop();
  }
});

test('does not start a compiler when an asset reference resolves to an SVG image', async () => {
  const starter = vi.fn();
  const vector = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['./diagram.svg'],
      base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
    },
  ]);
  vector.content += '\n![diagram](./diagram.svg)\n';
  const failure = await LocalSlidesRuntime.start(vector, starter).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SlidePreviewError);
  expect(failure).toEqual(expect.objectContaining({ diagnostic: { code: 'asset' } }));
  expect(starter).not.toHaveBeenCalled();
});

test('does not start a compiler when an asset masquerades as project configuration', async () => {
  const starter = vi.fn();
  const unsafe = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['./package.json'],
      base64: Buffer.from('{}').toString('base64'),
    },
  ]);
  unsafe.content += '\n![config](./package.json)\n';
  await expect(LocalSlidesRuntime.start(unsafe, starter)).rejects.toMatchObject({
    diagnostic: { code: 'asset' },
  });
  expect(starter).not.toHaveBeenCalled();
});

test('a workspace that cannot be created is a classified runtime failure and starts no compiler', async () => {
  const starter = vi.fn();
  const notADirectory = fileURLToPath(import.meta.url);
  const failure = await LocalSlidesRuntime.start(source(), starter, notADirectory).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(SlidePreviewError);
  expect(failure).toMatchObject({
    message: `Local slide preview start failed: ${process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR'}`,
    retryable: false,
    diagnostic: { code: 'runtime' },
  });
  expect(starter).not.toHaveBeenCalled();
});

test('a failed cleanup can be retried on the same owned compiler', async () => {
  let alive = true;
  let exit: (() => void) | undefined;
  let entry = '';
  const signal = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary signal failure'))
    .mockImplementation(async () => {
      alive = false;
      exit?.();
    });
  const runtime = await LocalSlidesRuntime.start(source(), async (path) => {
    entry = path;
    return {
      port: 12345,
      process: {
        pid: undefined,
        isAlive: () => alive,
        onExit: (callback) => {
          exit = () => callback(0);
        },
        signal,
      },
    };
  });
  try {
    await expect(runtime.stop()).rejects.toThrow('temporary signal failure');
    expect(runtime.isAlive()).toBe(true);
    await access(entry);
    await runtime.stop();
    expect(runtime.isAlive()).toBe(false);
    await expect(access(entry)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await runtime.stop();
  }
});

test('keeps the startup workspace until the failed owned compiler has exited', async () => {
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const { promise: killed, resolve: signalled } = Promise.withResolvers<void>();
  const process: SlidevProcess = {
    pid: undefined,
    isAlive: () => alive,
    onExit: (cb) => {
      exits.push(cb);
    },
    signal: async () => {
      signalled();
    },
  };
  let directory = '';
  const pending = LocalSlidesRuntime.start(source(), async (_entry, root) => {
    directory = root;
    return startLocalSlidev({
      findFreePort: async () => 12345,
      spawnSlidev: () => process,
      probeReady: async () => ({ reachable: true, hasVersionMeta: false }),
      now: Date.now,
      delay: async () => {},
    });
  });
  const rejected = expect(pending).rejects.toMatchObject({ diagnostic: { code: 'runtime' } });
  await killed;
  await access(directory);
  alive = false;
  for (const exit of exits) exit(0);
  await rejected;
  await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a startup cleanup deadline retains the actual adapter owner and quota until exit', async () => {
  vi.useFakeTimers();
  let alive = true,
    directory = '',
    signals = 0;
  const exits: ((code: number | null) => void)[] = [];
  const { promise: entered, resolve: cleanupStarted } = Promise.withResolvers<void>();
  const child: SlidevProcess = {
    pid: undefined,
    isAlive: () => alive,
    onExit: (callback) => {
      exits.push(callback);
    },
    signal: async () => {
      if (++signals === 2) cleanupStarted();
    },
  };
  const first = source();
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 1, (deck) =>
    LocalSlidesRuntime.start(deck, async (_entry, root) => {
      directory = root;
      return startLocalSlidev({
        findFreePort: async () => 12345,
        spawnSlidev: () => child,
        probeReady: async () => ({ reachable: true, hasVersionMeta: false }),
        now: Date.now,
        delay: async () => {},
      });
    }),
  );
  try {
    await manager.publish(first);
    const failed = manager
      .open(first.projectId, first.docId, 'fixture')
      .catch((error: unknown) => error);
    await entered;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await failed).toBeInstanceOf(PreviewRuntimeStartError);
    await access(directory);
    await expect(manager.publish({ ...source(), projectId: first.projectId })).rejects.toThrow(
      'capacity',
    );
    alive = false;
    for (const exit of exits) exit(0);
    await manager.sweep();
    await vi.waitFor(async () => {
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    await manager.publish({ ...source(), projectId: first.projectId });
  } finally {
    alive = false;
    for (const exit of exits) exit(0);
    await manager.stop();
    vi.useRealTimers();
  }
});

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'retries actual POSIX workspace removal after permissions recover',
  async () => {
    let alive = true,
      directory = '';
    let exited: (() => void) | undefined;
    const runtime = await LocalSlidesRuntime.start(source(), async (_entry, root) => {
      directory = root;
      return {
        port: 12345,
        process: {
          pid: undefined,
          isAlive: () => alive,
          onExit: (callback) => {
            exited = () => callback(0);
          },
          signal: async () => {
            alive = false;
            exited?.();
          },
        },
      };
    });
    try {
      await chmod(directory, 0o500);
      await expect(runtime.stop()).rejects.toMatchObject({ code: 'EACCES' });
      expect(runtime.isAlive()).toBe(false);
      await chmod(directory, 0o700);
      await runtime.stop();
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await chmod(directory, 0o700).catch(() => {});
      await runtime.stop();
    }
  },
);

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'an update the projection cannot write is a non-retryable runtime failure naming its errno',
  async () => {
    let alive = true;
    let entryFolder = '';
    const initial = source();
    const runtime = await LocalSlidesRuntime.start(initial, async (entry) => {
      entryFolder = dirname(entry);
      return {
        port: 12345,
        process: {
          pid: undefined,
          isAlive: () => alive,
          onExit: () => undefined,
          signal: async () => {
            alive = false;
          },
        },
      };
    });
    await chmod(entryFolder, 0o500);
    try {
      await expect(
        runtime.update({ ...initial, seq: 1, content: `${initial.content}\n# Next\n` }),
      ).rejects.toMatchObject({
        message: 'Local slide preview update failed: EACCES',
        retryable: false,
        diagnostic: { code: 'runtime' },
      });
    } finally {
      await chmod(entryFolder, 0o700);
      await runtime.stop();
    }
  },
);
