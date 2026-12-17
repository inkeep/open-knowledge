import {
  existsSync as fsExistsSync,
  lstatSync as fsLstatSync,
  mkdirSync as fsMkdirSync,
  readdirSync as fsReaddirSync,
  readFileSync as fsReadFileSync,
  rmSync as fsRmSync,
  statSync as fsStatSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import {
  cloudSkillFolderState,
  cloudSkillRootDir,
  findRetiredBuiltinSkillCopies,
  isCloudUserSkillHostPresent,
  sweepRetiredBuiltinSkillCopies,
} from '@inkeep/openknowledge';
import {
  ALL_EDITOR_IDS,
  CLOUD_SKILL_ROOTS,
  type CloudSkillRootPick,
  currentDesktopProduct,
  type EditorId,
  openKnowledgeSkillTextFor,
  pickCloudSkillRoots,
  resolveBundleEnabled,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';
import { classifyInstallShape } from './install-shape.ts';

interface SkillReclaimLogger {
  event(payload: { event: string; [key: string]: unknown }): void;
  warn(message: string, ctx?: object): void;
}

const DEFAULT_LOGGER: SkillReclaimLogger = {
  event: (payload) => console.warn(JSON.stringify(payload)),
  warn: (message, ctx) => console.warn('[skill-reclaim]', message, ctx ?? ''),
};

interface SkillFsOps {
  existsSync(path: string): boolean;
  isDirectory(path: string): boolean;
  lstatSync(path: string): NonNullable<ReturnType<typeof fsLstatSync>>;
  readdirSync(path: string): string[];
  readFileSync(path: string): Buffer;
  writeFileSync(path: string, content: Buffer): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

const defaultFsOps: SkillFsOps = {
  existsSync: (path) => fsExistsSync(path),
  isDirectory: (path) => {
    try {
      return fsStatSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  lstatSync: (path) => fsLstatSync(path),
  readdirSync: (path) => fsReaddirSync(path),
  readFileSync: (path) => fsReadFileSync(path),
  writeFileSync: (path, content) => {
    fsWriteFileSync(path, content);
  },
  mkdirSync: (path, options) => {
    fsMkdirSync(path, options);
  },
  rmSync: (path, options) => {
    fsRmSync(path, options);
  },
};

function copyDirContents(sourceDir: string, destDir: string, fs: SkillFsOps): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir)) {
    const src = join(sourceDir, entry);
    const dst = join(destDir, entry);
    if (fs.isDirectory(src)) {
      copyDirContents(src, dst, fs);
    } else {
      fs.writeFileSync(dst, fs.readFileSync(src));
    }
  }
}

type UserSkillReclaimEntry = {
  kind: 'host';
  hostDir: string;
  editorId: string;
  path: string;
  status: 'written' | 'skipped-present' | 'skipped-foreign' | 'failed';
  error?: string;
};

export type UserSkillReclaimResult =
  | { status: 'skipped'; reason: string }
  | { status: 'done'; version: string; entries: UserSkillReclaimEntry[] };

export function userSkillInstallOutcome(
  result: UserSkillReclaimResult,
  names: readonly string[],
  installed: (name: string) => boolean,
): { ok: true } | { ok: false; error: string } {
  if (names.length === 0) return { ok: true };
  if (result.status === 'skipped') {
    return { ok: false, error: `Couldn't install ${names.join(', ')} (${result.reason}).` };
  }
  const blocked = result.entries.filter(
    (entry) =>
      names.includes(basename(entry.path)) &&
      (entry.status === 'failed' || entry.status === 'skipped-foreign'),
  );
  if (blocked.length > 0)
    return {
      ok: false,
      error: `Couldn't install ${names.join(', ')}: ${blocked.map((entry) => `${entry.path} (${entry.error ?? (entry.status === 'skipped-foreign' ? 'not written by OpenKnowledge' : 'write failed')})`).join('; ')}.`,
    };
  const missing = names.find((name) => !installed(name));
  return missing === undefined
    ? { ok: true }
    : { ok: false, error: `Couldn't install ${missing}.` };
}

interface ReclaimUserSkillsOpts {
  home: string;
  isPackaged: boolean;
  platform: 'darwin' | 'win32' | 'linux' | string;
  executablePath: string;
  env?: Record<string, string | undefined>;
  forceEnv?: string | null | undefined;
  reclaimDisableEnv?: string | null | undefined;
  seed?: boolean;
  deps: {
    userGlobalBundles: ReadonlyArray<{ id: string; name: string }>;
    resolveBundledSkillDir(bundle: string): string;
    readServerPackageVersion(): Promise<string>;
    readBundleDecision(home: string, bundleName: string): Promise<boolean | null>;
    writeBundleDecision(home: string, bundleName: string, enabled: boolean): Promise<void>;
    removeBundleFromDisk(bundleId: string): readonly string[];
    writeTargetVersion(
      home: string,
      target: 'cli-hosts',
      version: string,
      surface: 'desktop-direct',
    ): Promise<void>;
    recordSkillInstallEvent(event: {
      ts: string;
      surface: 'desktop-direct';
      target: 'cli-hosts';
      bundle?: string;
      outcome: 'installed' | 'failed';
      version?: string;
      reason?: string;
    }): Promise<void>;
  };
  fs?: SkillFsOps;
  now?: () => Date;
  logger?: SkillReclaimLogger;
}

type Env = Record<string, string | undefined>;

interface CloudUserBundlePlacement {
  readonly present: readonly CloudSkillRootPick[];
  readonly picks: readonly CloudSkillRootPick[];
  readonly foreign: readonly CloudSkillRootPick[];
  readonly unreadable: readonly CloudSkillRootPick[];
}

function cloudUserBundleDir(home: string, root: string, bundleDirName: string, env: Env): string {
  return join(cloudSkillRootDir('user', home, root, env), bundleDirName);
}

function cloudUserBundleState(path: string, fs: SkillFsOps) {
  return cloudSkillFolderState(
    path,
    fs === defaultFsOps
      ? {}
      : {
          exists: (candidate) => fs.existsSync(candidate),
          readText: (candidate) => fs.readFileSync(candidate).toString('utf8'),
        },
  );
}

function cloudUserBundlePlacement(
  home: string,
  bundleDirName: string,
  env: Env,
  fs: SkillFsOps,
): CloudUserBundlePlacement {
  const exists = (path: string) => fs.existsSync(path);
  const stateAt = (root: string) =>
    cloudUserBundleState(cloudUserBundleDir(home, root, bundleDirName, env), fs);
  const detected: EditorId[] = ALL_EDITOR_IDS.filter((id) =>
    isCloudUserSkillHostPresent(id, home, { env, exists }),
  );
  const present: CloudSkillRootPick[] = [];
  for (const editor of detected) {
    const root = skillRootsReadBy(editor, 'user').find((read) => stateAt(read) === 'cloud');
    if (root !== undefined && !present.some((copy) => copy.root === root)) {
      present.push({ editor, root });
    }
  }
  const presentRoots = present.map((copy) => copy.root);
  const blocked = (state: 'foreign' | 'unreadable'): CloudSkillRootPick[] =>
    detected.flatMap((editor) => {
      const root = CLOUD_SKILL_ROOTS.user[editor];
      const served = skillRootsReadBy(editor, 'user').some((read) => presentRoots.includes(read));
      return root === null || served || stateAt(root) !== state ? [] : [{ editor, root }];
    });
  const foreign = blocked('foreign');
  const unreadable = blocked('unreadable');
  return {
    present,
    picks: pickCloudSkillRoots(
      detected.filter(
        (editor) => ![...foreign, ...unreadable].some((copy) => copy.editor === editor),
      ),
      'user',
      presentRoots,
    ),
    foreign,
    unreadable,
  };
}

function homeRelativeDisplay(path: string, home: string): string {
  const rel = relative(home, path);
  return rel.startsWith('..') || rel === path ? path : `~/${rel.split(sep).join('/')}`;
}

export function cloudUserBundleDisclosure(
  home: string,
  bundleDirName: string,
  opts: { env?: Env; fs?: SkillFsOps } = {},
): { installed: boolean; paths: string[] } {
  const env = opts.env ?? process.env;
  const { present, picks } = cloudUserBundlePlacement(
    home,
    bundleDirName,
    env,
    opts.fs ?? defaultFsOps,
  );
  return {
    installed: present.length > 0,
    paths: [...present, ...picks].map(({ root }) =>
      homeRelativeDisplay(cloudUserBundleDir(home, root, bundleDirName, env), home),
    ),
  };
}

function installCloudUserBundle(
  home: string,
  bundleDirName: string,
  sourceDir: string,
  fs: SkillFsOps,
  logger: SkillReclaimLogger,
  version: string,
  env: Env,
): { entries: UserSkillReclaimEntry[]; anyWritten: boolean; anyDestinationSucceeded: boolean } {
  const { present, picks, foreign, unreadable } = cloudUserBundlePlacement(
    home,
    bundleDirName,
    env,
    fs,
  );
  const entries: UserSkillReclaimEntry[] = [
    ...present.map(({ editor, root }) => ({
      kind: 'host' as const,
      hostDir: root,
      editorId: editor,
      path: cloudUserBundleDir(home, root, bundleDirName, env),
      status: 'skipped-present' as const,
    })),
    ...unreadable.map(({ editor, root }) => ({
      kind: 'host' as const,
      hostDir: root,
      editorId: editor,
      path: cloudUserBundleDir(home, root, bundleDirName, env),
      status: 'failed' as const,
      error: `Could not read the existing skill at ${cloudUserBundleDir(home, root, bundleDirName, env)}.`,
    })),
    ...foreign.map(({ editor, root }) => ({
      kind: 'host' as const,
      hostDir: root,
      editorId: editor,
      path: cloudUserBundleDir(home, root, bundleDirName, env),
      status: 'skipped-foreign' as const,
    })),
  ];
  for (const { editor, root } of picks) {
    const dest = cloudUserBundleDir(home, root, bundleDirName, env);
    try {
      fs.mkdirSync(dirname(dest), { recursive: true });
      fs.mkdirSync(dest);
      copyDirContents(sourceDir, dest, fs);
      const skillMd = join(dest, 'SKILL.md');
      fs.writeFileSync(
        skillMd,
        Buffer.from(
          openKnowledgeSkillTextFor(
            fs.readFileSync(join(sourceDir, 'SKILL.md')).toString('utf8'),
            currentDesktopProduct(),
          ),
        ),
      );
      entries.push({
        kind: 'host',
        hostDir: root,
        editorId: editor,
        path: dest,
        status: 'written',
      });
      logger.event({
        event: 'user-skill-reclaim-host-written',
        editorId: editor,
        path: dest,
        preexisting: false,
        version,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      entries.push({
        kind: 'host',
        hostDir: root,
        editorId: editor,
        path: dest,
        status: 'failed',
        error,
      });
      logger.event({
        event: 'user-skill-reclaim-host-failed',
        editorId: editor,
        path: dest,
        error,
      });
    }
  }
  return {
    entries,
    anyWritten: entries.some((entry) => entry.status === 'written'),
    anyDestinationSucceeded: entries.some(
      (entry) => entry.status === 'written' || entry.status === 'skipped-present',
    ),
  };
}

export async function reconcileUserGlobalSkillBundles(
  opts: ReclaimUserSkillsOpts,
): Promise<UserSkillReclaimResult> {
  const {
    home,
    isPackaged,
    platform,
    executablePath,
    forceEnv,
    reclaimDisableEnv,
    deps,
    fs = defaultFsOps,
    now,
    logger = DEFAULT_LOGGER,
  } = opts;
  const nowDate = (): Date => (now ? now() : new Date());
  const env = opts.env ?? process.env;

  if (opts.seed === false) return { status: 'skipped', reason: 'consent-required' };
  if (reclaimDisableEnv === '1') return { status: 'skipped', reason: 'reclaim-disabled' };
  if (!isPackaged && forceEnv !== '1') return { status: 'skipped', reason: 'dev-mode' };
  const installShape = classifyInstallShape(platform, executablePath, env);
  if (installShape.kind === 'appimage') {
    return { status: 'skipped', reason: 'appimage-ephemeral' };
  }
  if (installShape.kind === 'unsupported') {
    return { status: 'skipped', reason: 'bad-executable-path' };
  }

  const product = currentDesktopProduct();
  const resolvedBundles: Array<{ id: string; name: string; sourceDir: string }> = [];
  let lastResolveError: string | null = null;
  for (const bundle of deps.userGlobalBundles) {
    try {
      resolvedBundles.push({
        ...bundle,
        name: bundle.id === 'discovery' ? product.discoverySkillDirName : bundle.name,
        sourceDir: deps.resolveBundledSkillDir(bundle.id),
      });
    } catch (err) {
      lastResolveError = err instanceof Error ? err.message : String(err);
    }
  }
  if (resolvedBundles.length === 0) {
    logger.event({
      event: 'user-skill-reclaim-bundle-missing',
      error: lastResolveError ?? 'no user-global bundles',
    });
    await deps
      .recordSkillInstallEvent({
        ts: nowDate().toISOString(),
        surface: 'desktop-direct',
        target: 'cli-hosts',
        outcome: 'failed',
        reason: `bundle-missing:${lastResolveError}`,
      })
      .catch(() => {});
    return { status: 'skipped', reason: 'bundle-missing' };
  }

  let version: string;
  try {
    version = await deps.readServerPackageVersion();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.event({ event: 'user-skill-reclaim-version-read-failed', error });
    await deps
      .recordSkillInstallEvent({
        ts: nowDate().toISOString(),
        surface: 'desktop-direct',
        target: 'cli-hosts',
        bundle: 'discovery',
        outcome: 'failed',
        reason: `version-read-failed:${error}`,
      })
      .catch(() => {});
    return { status: 'skipped', reason: 'version-read-failed' };
  }

  const replacing = new Set(
    product.discoverySkillDirName === 'openknowledge-oss'
      ? []
      : findRetiredBuiltinSkillCopies({ home, env })
          .filter((copy) => copy.state === 'ours')
          .map((copy) => copy.successor),
  );
  const gatedBundles: typeof resolvedBundles = [];
  for (const bundle of resolvedBundles) {
    const onDisk =
      cloudUserBundlePlacement(home, bundle.name, env, fs).present.length > 0 ||
      replacing.has(bundle.name);
    const read = await deps.readBundleDecision(home, bundle.name).then(
      (decision) => ({ ok: true as const, decision }),
      () => ({ ok: false as const, decision: null }),
    );
    if (!read.ok) {
      logger.event({ event: 'user-skill-reclaim-decision-read-failed', bundle: bundle.id });
      continue;
    }
    const { decision } = read;
    if (!resolveBundleEnabled(decision, { installedOnDisk: onDisk })) {
      if (onDisk) {
        try {
          const kept = deps.removeBundleFromDisk(bundle.id);
          logger.event(
            kept.length === 0
              ? { event: 'user-skill-reclaim-bundle-declined-removed', bundle: bundle.id }
              : {
                  event: 'user-skill-reclaim-bundle-declined-kept',
                  bundle: bundle.id,
                  kept: kept.length,
                },
          );
        } catch (err) {
          logger.event({
            event: 'user-skill-reclaim-bundle-remove-failed',
            bundle: bundle.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      continue;
    }
    if (decision === null && onDisk) {
      try {
        await deps.writeBundleDecision(home, bundle.name, true);
      } catch (err) {
        logger.event({
          event: 'user-skill-reclaim-grandfather-write-failed',
          bundle: bundle.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    gatedBundles.push(bundle);
  }

  if (gatedBundles.length === 0) {
    return { status: 'skipped', reason: 'all-bundles-declined' };
  }

  const entries: UserSkillReclaimEntry[] = [];
  const installedBundleNames: string[] = [];
  const bundleResults: Array<{ id: string; landed: boolean; failed: boolean }> = [];
  for (const bundle of gatedBundles) {
    const result = installCloudUserBundle(
      home,
      bundle.name,
      bundle.sourceDir,
      fs,
      logger,
      version,
      env,
    );
    if (result.anyWritten) installedBundleNames.push(bundle.name);
    entries.push(...result.entries);
    bundleResults.push({
      id: bundle.id,
      landed: result.anyDestinationSucceeded,
      failed: result.entries.some((e) => e.status === 'failed'),
    });
  }

  const unlanded = new Set(
    gatedBundles.flatMap((bundle) =>
      bundleResults.some((result) => result.id === bundle.id && !result.landed)
        ? [bundle.name]
        : [],
    ),
  );
  if (product.discoverySkillDirName !== 'openknowledge-oss')
    for (const outcome of sweepRetiredBuiltinSkillCopies({ home, env, keepSuccessors: unlanded }))
      logger.event({ event: 'user-skill-reclaim-retired-copy', ...outcome });

  const anyWriteSucceeded = installedBundleNames.length > 0;
  const allBundlesLanded = bundleResults.every((b) => b.landed);
  if (anyWriteSucceeded && allBundlesLanded) {
    let stateWriteError: string | null = null;
    try {
      await deps.writeTargetVersion(home, 'cli-hosts', version, 'desktop-direct');
    } catch (err) {
      stateWriteError = err instanceof Error ? err.message : String(err);
      logger.warn('writeTargetVersion failed', { error: stateWriteError });
    }
    for (const bundle of gatedBundles) {
      await deps
        .recordSkillInstallEvent({
          ts: nowDate().toISOString(),
          surface: 'desktop-direct',
          target: 'cli-hosts',
          bundle: bundle.id,
          outcome: stateWriteError === null ? 'installed' : 'failed',
          version,
          ...(stateWriteError === null ? {} : { reason: `state-write-failed:${stateWriteError}` }),
        })
        .catch(() => {});
    }
  } else {
    for (const { id, failed } of bundleResults) {
      if (!failed) continue;
      await deps
        .recordSkillInstallEvent({
          ts: nowDate().toISOString(),
          surface: 'desktop-direct',
          target: 'cli-hosts',
          bundle: id,
          outcome: 'failed',
          version,
          reason: 'all-targets-failed',
        })
        .catch(() => {});
    }
  }

  return { status: 'done', version, entries };
}
