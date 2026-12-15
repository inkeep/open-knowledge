import { posix } from 'node:path';
import {
  locateServedSkillPath,
  SKILL_SERVE_MAX_BYTES,
  SKILL_SERVE_MAX_FILES,
  skillFileDigest,
  skillHostPrecedenceRank,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import { type BrainActionAuthority, withSkillCopySync } from '../brain-action-authority.ts';
import { quoteForShell } from '../mcp/brain/shared/paths.ts';
import { getLogger } from '../runtime-logger.ts';
import type { DocId } from '../storage/doc-id.ts';
import type {
  CatalogSnapshotEntry,
  FolderNode,
  SkillCopyPlacement,
  SkillCopyPlacementStore,
  StoredHeadResult,
  StoredHeadVersion,
} from '../storage/providers.ts';
import { StaleStagedWriteError } from '../storage/providers.ts';
import { skillFolders } from './catalog.ts';

const DEBOUNCE_MS = 500;

const log = getLogger('skill-copy-sync');

export interface SkillCopyConversionDeps {
  readonly catalogSnapshot: () => readonly CatalogSnapshotEntry[];
  readonly folderGraph: () => readonly FolderNode[];
  readonly readStoredHead: (name: DocumentPath) => Promise<StoredHeadResult>;
  readonly run: (
    command: string,
    summary: string,
    expectedHeads: readonly { readonly name: DocumentPath; readonly version: StoredHeadVersion }[],
    expectedFolders: readonly { readonly path: string; readonly files: readonly string[] }[],
  ) => Promise<ExecCallOutcome>;
}

interface SkillCopySyncDeps extends SkillCopyConversionDeps {
  readonly pathForId: (id: DocId) => DocumentPath | undefined;
  readonly onAppended: (listener: (docId: DocId) => void) => () => void;
  readonly onCatalogChange: (listener: () => void) => () => void;
  readonly placements: SkillCopyPlacementStore;
}

export interface RecordedSkillCopy {
  readonly skillName: string;
  readonly copyPath: string;
}

export interface SkillCopySync {
  record(
    skillName: string,
    copyPaths: readonly string[],
    authority?: BrainActionAuthority,
  ): Promise<void>;
  forget(
    skillName: string,
    copyPaths?: readonly string[],
    authority?: BrainActionAuthority,
  ): Promise<void>;
  placements?(): Promise<readonly SkillCopyPlacement[]>;
  settled(): Promise<void>;
  close(): Promise<void>;
}

interface FolderState {
  readonly path: string;
  readonly rank: number;
  readonly assets: ReadonlyMap<string, string>;
  readonly files: ReadonlyMap<string, string>;
  readonly heads: ReadonlyMap<DocumentPath, StoredHeadVersion>;
  readonly hash: string;
  readonly hasPendingAsset: boolean;
}

function skillPathSignature(
  snapshot: readonly CatalogSnapshotEntry[],
  folders: readonly FolderNode[],
): string {
  return (
    JSON.stringify(folders.flatMap((folder) => folder.assets ?? [])) +
    snapshot
      .map((entry) => entry.path)
      .filter((path) => locateServedSkillPath(path) !== null)
      .sort()
      .join('\n')
  );
}

async function* readFolders(
  deps: Pick<SkillCopyConversionDeps, 'catalogSnapshot' | 'folderGraph' | 'readStoredHead'>,
  names?: ReadonlySet<string>,
) {
  const snapshot = deps.catalogSnapshot();
  const documentPaths = new Map<string, DocumentPath>(
    snapshot.map((entry) => [entry.path, entry.path]),
  );
  const byName = new Map<string, ReturnType<typeof skillFolders>>();
  for (const folder of skillFolders(snapshot, deps.folderGraph())) {
    if (names !== undefined && !names.has(folder.name)) continue;
    byName.set(folder.name, [...(byName.get(folder.name) ?? []), folder]);
  }
  for (const [name, folders] of byName) {
    const states: FolderState[] = [];
    for (const folder of folders) {
      const files = new Map<string, string>();
      const heads = new Map<DocumentPath, StoredHeadVersion>();
      let readable = folder.files.length + folder.assets.length <= SKILL_SERVE_MAX_FILES;
      let totalBytes = folder.assets.reduce((total, asset) => total + asset.byteLength, 0);
      for (const path of folder.files) {
        const head = await deps.readStoredHead(path);
        if (!head.ok || head.version === undefined) {
          readable = false;
          break;
        }
        totalBytes += new TextEncoder().encode(head.content).byteLength;
        const rel = path.slice(folder.path.length + 1);
        const digest = await skillFileDigest(head.content);
        files.set(rel, digest);
        heads.set(path, head.version);
      }
      const assets = new Map<string, string>();
      for (const asset of folder.assets) {
        if (!asset.sha256) {
          readable = false;
          break;
        }
        const rel = asset.path.slice(folder.path.length + 1);
        files.set(rel, asset.sha256);
        assets.set(rel, asset.sha256);
      }
      if (!readable || totalBytes > SKILL_SERVE_MAX_BYTES) continue;
      states.push({
        path: folder.path,
        rank: skillHostPrecedenceRank(folder.host),
        assets,
        files,
        heads,
        hash: await skillFileDigest(
          [...files]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([path, digest]) => `${path}\n${digest}\n`)
            .join(''),
        ),
        hasPendingAsset: folder.hasPendingAsset,
      });
    }
    if (states.length > 0) yield [name, states, documentPaths] as const;
  }
}

export async function convertRecordedSkillCopies(
  deps: SkillCopyConversionDeps,
  rows: readonly RecordedSkillCopy[],
  finish: () => Promise<void>,
): Promise<boolean> {
  const recordedPaths = new Map<string, Set<string>>();
  for (const row of rows)
    recordedPaths.set(
      row.skillName,
      (recordedPaths.get(row.skillName) ?? new Set()).add(row.copyPath),
    );
  const present = new Set(
    skillFolders(deps.catalogSnapshot(), deps.folderGraph()).map((folder) => folder.path),
  );
  let converted = 0;
  for await (const [name, folders] of readFolders(deps, new Set(recordedPaths.keys()))) {
    const recorded = recordedPaths.get(name) ?? new Set<string>();
    const ranked = [...folders].sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : 1));
    const canonical = ranked.find((folder) => !recorded.has(folder.path));
    if (canonical === undefined) continue;
    for (const copy of ranked) {
      if (!recorded.has(copy.path) || copy.hash !== canonical.hash) continue;
      if (canonical.hasPendingAsset || copy.hasPendingAsset) return false;
      const outcome = await deps
        .run(
          [
            'set -e',
            `rm -rf ${quoteForShell(copy.path)}`,
            `ln -s ${quoteForShell(posix.relative(posix.dirname(copy.path), canonical.path))} ${quoteForShell(copy.path)}`,
          ].join('\n'),
          `skill-copy-conversion: ${name}`,
          [...canonical.heads, ...copy.heads].map(([name, version]) => ({ name, version })),
          [canonical, copy].map((folder) => ({
            path: folder.path,
            files: [...folder.files.keys()].filter((path) => !folder.assets.has(path)).sort(),
          })),
        )
        .catch((error: unknown) => {
          if (error instanceof StaleStagedWriteError) return undefined;
          throw error;
        });
      if (outcome?.kind === 'ran' && outcome.run.exitCode === 0) converted += 1;
      else if (
        outcome !== undefined &&
        (outcome.kind !== 'refused' || outcome.run.refusal.retryable)
      )
        return false;
    }
  }
  await finish();
  log.info(
    {
      converted,
      skipped: rows.filter((row) => present.has(row.copyPath)).length - converted,
    },
    'Recorded skill copies that matched their source became links',
  );
  return true;
}

export function createSkillCopySync(deps: SkillCopySyncDeps): SkillCopySync {
  let retired = false;
  const recordedAtStart = deps.placements.converted?.().then(async (done) => {
    retired = done;
    return done ? [] : deps.placements.list();
  });

  const refresh = async (): Promise<boolean> => {
    const snapshot = deps.catalogSnapshot();
    const folderGraph = deps.folderGraph();
    const skillFolderList = skillFolders(snapshot, folderGraph);
    const realFolders = new Set([
      ...folderGraph.map((folder) => folder.path),
      ...skillFolderList.map((folder) => folder.path),
    ]);
    const listed = await deps.placements.list();
    const vanished = new Map<string, string[]>();
    for (const row of listed)
      if (!realFolders.has(row.copyPath))
        vanished.set(row.skillName, [...(vanished.get(row.skillName) ?? []), row.copyPath]);
    for (const [name, paths] of vanished) await deps.placements.forget(name, paths);
    const rows = listed.filter((row) => realFolders.has(row.copyPath));
    const counts = new Map<string, number>();
    for (const folder of skillFolderList)
      counts.set(folder.name, (counts.get(folder.name) ?? 0) + 1);
    const names = new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
    if (names.size === 0) return true;
    const recorded: SkillCopyPlacement[] = [];
    let succeeded = true;
    for await (const [name, folders, documentPaths] of readFolders(deps, names)) {
      const synced = new Map(
        rows.filter((row) => row.skillName === name).map((row) => [row.copyPath, row.syncedHash]),
      );
      const ranked = [...folders].sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : 1));
      let canonical = ranked.find((folder) => !synced.has(folder.path));
      if (!canonical) {
        canonical = ranked.find((folder) => folder.hash === synced.get(folder.path));
        if (canonical) await deps.placements.forget(name, [canonical.path]);
        else await deps.placements.forget(name);
      }
      if (!canonical || canonical.hasPendingAsset) continue;
      for (const copy of ranked) {
        if (copy === canonical) continue;
        const placement = { skillName: name, copyPath: copy.path, syncedHash: canonical.hash };
        const syncedHash = synced.get(copy.path);
        if (copy.hash === canonical.hash) {
          if (syncedHash !== copy.hash) recorded.push(placement);
          continue;
        }
        if (syncedHash !== copy.hash) continue;
        const expectedHeads = new Map<DocumentPath, StoredHeadVersion>([
          ...canonical.heads,
          ...copy.heads,
        ]);
        const expectedFolders = [canonical, copy].map((folder) => ({
          path: folder.path,
          files: [...folder.files.keys()].filter((path) => !folder.assets.has(path)).sort(),
        }));
        const dirs = new Set<string>();
        const writes: string[] = [];
        let readable = true;
        for (const [rel, digest] of canonical.files) {
          if (copy.files.get(rel) === digest) continue;
          const path = `${copy.path}/${rel}`;
          if (canonical.assets.has(rel)) {
            const asset = deps
              .folderGraph()
              .flatMap((folder) => folder.assets ?? [])
              .find((asset) => asset.path === `${canonical.path}/${rel}`);
            if (asset?.state !== undefined || asset?.sha256 !== digest) {
              readable = false;
              break;
            }
            dirs.add(posix.dirname(path));
            if (copy.files.has(rel)) writes.push(`rm -f ${quoteForShell(path)}`);
            writes.push(`cp ${quoteForShell(`${canonical.path}/${rel}`)} ${quoteForShell(path)}`);
            continue;
          }
          const sourcePath = documentPaths.get(`${canonical.path}/${rel}`);
          const source =
            sourcePath === undefined ? undefined : await deps.readStoredHead(sourcePath);
          if (!source?.ok || (await skillFileDigest(source.content)) !== digest) {
            readable = false;
            break;
          }
          dirs.add(posix.dirname(path));
          if (copy.assets.has(rel)) writes.push(`rm -f ${quoteForShell(path)}`);
          writes.push(`cp ${quoteForShell(`${canonical.path}/${rel}`)} ${quoteForShell(path)}`);
        }
        if (!readable) {
          succeeded = false;
          continue;
        }
        const stale = new Set([...copy.files.keys()].filter((rel) => !canonical.files.has(rel)));
        for (const rel of canonical.files.keys())
          if ([...copy.files.keys()].some((path) => path.startsWith(`${rel}/`))) stale.add(rel);
        const commands = [
          'set -e',
          ...(stale.size > 0
            ? [`rm -rf ${[...stale].map((rel) => quoteForShell(`${copy.path}/${rel}`)).join(' ')}`]
            : []),
          ...(dirs.size > 0 ? [`mkdir -p ${[...dirs].map(quoteForShell).join(' ')}`] : []),
          ...writes,
        ];
        const outcome = await deps.run(
          commands.join('\n'),
          `skill-copy-sync: ${name}`,
          [...expectedHeads].map(([name, version]) => ({ name, version })),
          expectedFolders,
        );
        if (outcome.kind === 'ran' && outcome.run.exitCode === 0)
          await deps.placements.record([placement]);
        else if (outcome.kind === 'refused' && !outcome.run.refusal.retryable)
          log.warn(
            { outcome: outcome.kind, code: outcome.run.refusal.code },
            'skill copy refresh was refused',
          );
        else {
          succeeded = false;
          log.warn({ outcome: outcome.kind }, 'skill copy refresh did not apply');
        }
      }
    }
    await deps.placements.record(recorded);
    return succeeded;
  };

  const pass = async (): Promise<boolean> => {
    const rows = await recordedAtStart;
    if (retired) return true;
    const refreshed = await refresh();
    if (!refreshed || rows === undefined) return refreshed;
    return convertRecordedSkillCopies(deps, rows, async () => {
      await deps.placements.finishConversion?.();
      retired = true;
    });
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = DEBOUNCE_MS;
  let running: Promise<void> = Promise.resolve();
  let closed = false;
  const fire = () => {
    timer = undefined;
    running = running
      .then(() => withSkillCopySync(pass))
      .then(
        (succeeded) => {
          if (succeeded) retryDelay = DEBOUNCE_MS;
          else retry();
        },
        (error: unknown) => {
          if (error instanceof StaleStagedWriteError)
            log.debug({}, 'skill copy sync skipped a stale refresh');
          else log.error({ err: error }, 'skill copy sync pass failed');
          retry();
        },
      );
  };
  const retry = () => {
    if (closed || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      fire();
    }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, 30_000);
  };
  const trigger = () => {
    if (closed) return;
    if (timer !== undefined) clearTimeout(timer);
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = DEBOUNCE_MS;
    timer = setTimeout(fire, DEBOUNCE_MS);
    timer.unref?.();
  };

  let signature = skillPathSignature(deps.catalogSnapshot(), deps.folderGraph());
  const unsubscribes = [
    deps.onAppended((docId) => {
      const name = deps.pathForId(docId);
      if (name !== undefined && locateServedSkillPath(name) !== null) trigger();
    }),
    deps.onCatalogChange(() => {
      const next = skillPathSignature(deps.catalogSnapshot(), deps.folderGraph());
      if (next === signature) return;
      signature = next;
      trigger();
    }),
  ];
  trigger();

  return {
    async record(skillName, copyPaths, authority) {
      await recordedAtStart;
      if (retired) return;
      for await (const [, folders] of readFolders(deps, new Set([skillName])))
        await deps.placements.record(
          folders
            .filter((folder) => copyPaths.includes(folder.path))
            .map((folder) => ({ skillName, copyPath: folder.path, syncedHash: folder.hash })),
          authority,
        );
    },
    forget: (skillName, copyPaths, authority) =>
      deps.placements.forget(skillName, copyPaths, authority),
    placements: () => deps.placements.list(),
    async settled() {
      for (;;) {
        if (timer !== undefined) {
          clearTimeout(timer);
          fire();
        }
        const current = running;
        await current;
        if (timer === undefined && current === running) return;
      }
    },
    async close() {
      closed = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      await running;
    },
  };
}
