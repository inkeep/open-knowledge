import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, posix, resolve, sep } from 'node:path';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core';
import {
  SLIDE_IMAGE_EXTENSIONS,
  SlidePreviewError,
  slideImageReferences,
} from '@inkeep/openknowledge-core/slides-preview';
import { toMarkdown } from 'mdast-util-to-markdown';
import { getLogger } from '../desktop-logger.ts';
import {
  compiledSlideRefusal,
  type DeckAdmission,
  type DeckSource,
  deckPreset,
  inProcessDeckAdmission,
} from '../slides-preview/admission.ts';
import { localPreviewFailure } from '../slides-preview/local-failure.ts';
import type { PreviewRuntime } from '../slides-preview/manager.ts';
import { PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import {
  type SlidevDeckCheck,
  type SlidevProcess,
  type SlidevStartFailure,
  type StartSlidevDeps,
  startSlidevServer,
} from '../slidev-server.ts';

export type LocalSlidevStarter = (
  entry: string,
  directory: string,
  compilerToken: string,
  preset: 'default' | 'none',
) => Promise<{ port: number; process: SlidevProcess }>;

const log = getLogger('cloud-local-slides');
const SLIDE_IMAGE_FILE = new RegExp(`\\.(${SLIDE_IMAGE_EXTENSIONS.join('|')})$`, 'i');
const DECK_CHECK_TIMEOUT_MS = 20_000;
export class LocalSlidevStartError extends SlidePreviewError {
  readonly reason: SlidevStartFailure;
  constructor(reason: SlidevStartFailure, output: string | undefined) {
    super({ code: 'runtime' }, reason === 'timeout' || reason === 'port-error');
    this.reason = reason;
    this.message = `Local Slidev startup failed: ${reason}${output ? `\n${output}` : ''}`;
  }
}
export class LocalSlidevRefusal extends Error {
  readonly sourceIndex: number;
  constructor(sourceIndex: number) {
    super('Local compiler refused a slide');
    this.sourceIndex = sourceIndex;
  }
}
class LocalSlidevCleanupError extends Error {
  readonly process: SlidevProcess;
  readonly exited: Promise<void>;
  constructor(process: SlidevProcess, exited: Promise<void>, cause?: unknown) {
    super('Local compiler did not exit', { cause });
    this.process = process;
    this.exited = exited;
  }
}

async function waitForExit(process: SlidevProcess, exited: Promise<void>): Promise<void> {
  if (!process.isAlive()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new LocalSlidevCleanupError(process, exited)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (process.isAlive()) throw new LocalSlidevCleanupError(process, exited);
}

export async function startLocalSlidev(deps: StartSlidevDeps): ReturnType<LocalSlidevStarter> {
  let process: SlidevProcess | undefined;
  let exited: Promise<void> | undefined;
  try {
    const result = await startSlidevServer({
      ...deps,
      onSpawned: (child) => {
        process = child;
        exited = new Promise<void>((resolveExit) => child.onExit(() => resolveExit()));
        deps.onSpawned?.(child);
      },
    });
    if (result.ok) return { port: result.port, process: result.process };
    if (result.reason === 'refused') throw new LocalSlidevRefusal(result.sourceIndex);
    const failure = new LocalSlidevStartError(result.reason, process?.failureOutput);
    log.warn(
      {
        event: 'cloud.slides.start.failed',
        reason: result.reason,
        err: failure,
        pid: process?.pid,
      },
      'Local compiler failed to start',
    );
    throw failure;
  } catch (error) {
    if (process?.isAlive() && exited) {
      try {
        await process.signal('SIGKILL');
        await waitForExit(process, exited);
      } catch (cleanupError) {
        throw new LocalSlidevCleanupError(process, exited, cleanupError);
      }
    }
    throw error;
  }
}

function contained(root: string, path: string): string {
  const target = resolve(root, path);
  if (!target.startsWith(`${root}${sep}`) || /[\\\0:]/.test(path))
    throw new SlidePreviewError({ code: 'asset' }, false);
  return target;
}

async function writeOwned(root: string, path: string, bytes: string | Uint8Array): Promise<void> {
  const target = contained(root, path);
  const parents: string[] = [];
  for (let dir = dirname(target); dir !== root; dir = dirname(dir)) parents.unshift(dir);
  for (const dir of parents) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const metadata = await lstat(dir);
    if (metadata.isSymbolicLink() || !metadata.isDirectory())
      throw new SlidePreviewError({ code: 'asset' }, false);
  }
  const temporary = `${target}.ok-slides-${randomUUID()}`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function compileRefusal(source: DeckSource, sourceIndex: number, operation: 'start' | 'update') {
  log.warn(
    { event: 'cloud.slides.compile.refused', operation, sourceIndex },
    'Local compiler refused a slide',
  );
  return compiledSlideRefusal(source.content, sourceIndex);
}

const digestOf = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

function entryFile(name: string): string {
  const file = posix.basename(name);
  return file.toLowerCase().endsWith('.md') ? file : `${file}.md`;
}

function projectedSource(source: DeckSource): string {
  let content = source.content;
  const replacements: { start: number; end: number; text: string }[] = [];
  for (const image of slideImageReferences(content)) {
    const path = resolveAssetBrainPath(image.href, source.name, { literal: false });
    if (!path) throw new SlidePreviewError({ code: 'asset' }, false);
    replacements.push({
      start: image.start,
      end: image.end,
      text: toMarkdown({
        type: 'image',
        alt: image.alt,
        title: image.title,
        url: `/${path.split('/').map(encodeURIComponent).join('/')}`,
      }).trimEnd(),
    });
  }
  for (const replacement of replacements.sort((a, b) => b.start - a.start))
    content =
      content.slice(0, replacement.start) + replacement.text + content.slice(replacement.end);
  const head = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(content);
  if (!head) throw new SlidePreviewError({ code: 'frontmatter' }, false);
  const policy = [
    'editor: false',
    'mcp: false',
    'record: false',
    'presenter: false',
    'browserExporter: false',
    'remoteAssets: false',
    'wakeLock: false',
    'favicon: false',
    'fonts: { webfonts: [] }',
    'drawings: { enabled: false, persist: false }',
  ].join('\n');
  return `${head[0]}${policy}\n${content.slice(head[0].length)}`;
}

export class LocalSlidesRuntime implements PreviewRuntime {
  readonly id = randomUUID();
  readonly sourceName: string;
  readonly preset: 'default' | 'none';
  readonly port: number;
  readonly upstreamToken: string;
  private readonly directory: string;
  private readonly process: SlidevProcess;
  private readonly files: Map<string, string>;
  private readonly exited: Promise<void>;
  private readonly admission: DeckAdmission;
  private stopping: Promise<void> | undefined;
  private retired = false;
  private compiled: string;
  private abandonCheck: (() => void) | undefined;

  private constructor(
    source: DeckSource,
    directory: string,
    started: Awaited<ReturnType<LocalSlidevStarter>>,
    files: Map<string, string>,
    compilerToken: string,
    admission: DeckAdmission,
    compiled: string,
  ) {
    this.admission = admission;
    this.compiled = compiled;
    this.sourceName = source.name;
    this.preset = deckPreset(source.content);
    this.directory = directory;
    this.port = started.port;
    this.upstreamToken = compilerToken;
    this.process = started.process;
    this.files = files;
    this.exited = new Promise((resolveExit) => {
      this.process.onExit(() => resolveExit());
      if (!this.process.isAlive()) resolveExit();
    });
    void this.exited.then(() => this.abandonCheck?.());
  }

  static async start(
    source: DeckSource,
    starter: LocalSlidevStarter,
    workspaceRoot = tmpdir(),
    admission: DeckAdmission = inProcessDeckAdmission,
  ): Promise<LocalSlidesRuntime> {
    const validated = await admission.admit(source);
    let directory: string;
    try {
      directory = await mkdtemp(resolve(workspaceRoot, 'ok-cloud-slidev-'));
    } catch (thrown) {
      throw localPreviewFailure(thrown, 'start');
    }
    try {
      await chmod(directory, 0o700);
      await writeOwned(
        directory,
        'package.json',
        JSON.stringify({ type: 'module', private: true }),
      );
      const projected = projectedSource(validated);
      await writeOwned(directory, entryFile(validated.name), projected);
      const files = new Map<string, string>();
      await LocalSlidesRuntime.materialize(directory, validated, files);
      const compilerToken = randomBytes(32).toString('hex');
      const started = await starter(
        contained(directory, entryFile(validated.name)),
        directory,
        compilerToken,
        deckPreset(validated.content),
      );
      return new LocalSlidesRuntime(
        validated,
        directory,
        started,
        files,
        compilerToken,
        admission,
        digestOf(projected),
      );
    } catch (thrown) {
      const error =
        thrown instanceof LocalSlidevRefusal
          ? compileRefusal(validated, thrown.sourceIndex, 'start')
          : localPreviewFailure(thrown, 'start');
      if (error instanceof LocalSlidevCleanupError) {
        throw new PreviewRuntimeStartError(
          {
            isAlive: () => error.process.isAlive(),
            stop: async () => {
              if (error.process.isAlive()) await error.process.signal('SIGKILL');
              await waitForExit(error.process, error.exited);
              await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
            },
          },
          error,
        );
      }
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
      } catch (cleanupError) {
        throw new PreviewRuntimeStartError(
          {
            isAlive: () => false,
            stop: () =>
              rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }),
          },
          new AggregateError(
            [error, cleanupError],
            'Compiler startup and workspace cleanup failed',
          ),
        );
      }
      throw error;
    }
  }

  private static async materialize(
    root: string,
    source: DeckSource,
    previous: Map<string, string>,
  ) {
    const current = new Map<string, string>();
    for (const asset of source.assets) {
      for (const reference of new Set([asset.path, ...asset.references])) {
        const path = resolveAssetBrainPath(reference, source.name, { literal: false });
        if (!path || !SLIDE_IMAGE_FILE.test(path))
          throw new SlidePreviewError({ code: 'asset' }, false);
        for (const target of [path, `public/${path}`]) {
          const existing = current.get(target);
          if (existing !== undefined && existing !== asset.base64)
            throw new SlidePreviewError({ code: 'asset' }, false);
          current.set(target, asset.base64);
          if (previous.get(target) !== asset.base64)
            await writeOwned(root, target, Buffer.from(asset.base64, 'base64'));
        }
      }
    }
    for (const path of previous.keys())
      if (!current.has(path)) await rm(contained(root, path), { force: true });
    previous.clear();
    for (const [path, value] of current) previous.set(path, value);
  }

  async update(source: DeckSource): Promise<void> {
    const validated = await this.admission.admit(source);
    if (this.retired || validated.name !== this.sourceName)
      throw new SlidePreviewError({ code: 'runtime' }, false);
    const projected = projectedSource(validated);
    const digest = digestOf(projected);
    const write = async (entryChanged: boolean) => {
      try {
        await LocalSlidesRuntime.materialize(this.directory, validated, this.files);
        if (entryChanged) await writeOwned(this.directory, entryFile(validated.name), projected);
      } catch (error) {
        throw localPreviewFailure(error, 'update');
      }
    };
    if (digest === this.compiled) return write(false);
    const check = await this.compile(digest, () => write(true));
    if (!check.admitted) throw compileRefusal(validated, check.sourceIndex, 'update');
    this.compiled = digest;
  }

  private async compile(digest: string, write: () => Promise<void>): Promise<SlidevDeckCheck> {
    let checked: SlidevDeckCheck | undefined;
    let settle = () => {};
    const unsubscribe = this.process.onDeckCheck((check) => {
      if (check.digest !== digest) return;
      checked ??= check;
      settle();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await write();
      return await new Promise<SlidevDeckCheck>((resolveCheck, reject) => {
        const unavailable = () => reject(new SlidePreviewError({ code: 'runtime' }, true));
        settle = () => {
          if (checked) resolveCheck(checked);
        };
        settle();
        this.abandonCheck = unavailable;
        if (!this.process.isAlive()) unavailable();
        timer = setTimeout(unavailable, DECK_CHECK_TIMEOUT_MS);
      });
    } finally {
      this.abandonCheck = undefined;
      clearTimeout(timer);
      unsubscribe();
    }
  }

  isAlive(): boolean {
    return this.process.isAlive();
  }
  stop(): Promise<void> {
    this.retired = true;
    this.stopping ??= (async () => {
      if (this.process.isAlive()) await this.process.signal('SIGKILL');
      await waitForExit(this.process, this.exited);
      await rm(this.directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    })().catch((err: unknown) => {
      this.stopping = undefined;
      log.error(
        {
          event: 'cloud.slides.compiler.cleanup.failed',
          err,
          directory: this.directory,
          pid: this.process.pid,
        },
        'Local compiler cleanup failed',
      );
      throw err;
    });
    return this.stopping;
  }
}
