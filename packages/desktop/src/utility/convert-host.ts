import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type CloudConvertWaiting,
  type CloudConvertWaitingCause,
  mergeCloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import type {
  BrainImportBatch,
  BrainImportManifest,
} from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostError,
  ConvertHostIncoming,
  ConvertHostOutgoing,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../shared/convert-host-protocol.ts';

interface ConvertHostParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: ConvertHostOutgoing): void;
}

export interface ConvertHostModules {
  readonly local: typeof import('@inkeep/openknowledge-local-brain');
  readonly named: typeof import('@inkeep/openknowledge-node-sqlite-host/cloud-conversion');
  readonly daemon: typeof import('@inkeep/openknowledge-daemon');
  readonly receipt: typeof import('@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt');
  readonly records: typeof import('@inkeep/openknowledge-sqlite-storage/brain-import/records');
  readonly binding: typeof import('@inkeep/openknowledge-sqlite-storage/db/native-binding');
}

export interface ConvertHostContext {
  readonly modules: ConvertHostModules;
  readonly nativeBindingRoot: string | undefined;
  readonly stateRoot?: string;
}

function folderOf(brain: ConvertBrainRef): string {
  if (brain.contentDir === null) throw new Error('This brain has no folder');
  return brain.contentDir;
}

function namedLocation(brain: ConvertBrainRef): { name: string; brainsRoot: string } {
  return {
    name: brain.name || basename(brain.projectDir),
    brainsRoot: dirname(brain.projectDir),
  };
}

function binding(context: ConvertHostContext): {
  nativeBindingRoot?: string;
  stateRoot?: string;
} {
  return {
    ...(context.nativeBindingRoot === undefined
      ? {}
      : { nativeBindingRoot: context.nativeBindingRoot }),
    ...(context.stateRoot === undefined ? {} : { stateRoot: context.stateRoot }),
  };
}

function nativeOnly(context: ConvertHostContext): { nativeBindingRoot?: string } {
  return context.nativeBindingRoot === undefined
    ? {}
    : { nativeBindingRoot: context.nativeBindingRoot };
}

function resolvedNativeBinding(context: ConvertHostContext): { nativeBinding?: string } {
  return context.nativeBindingRoot === undefined
    ? {}
    : {
        nativeBinding: context.modules.binding.resolveCurrentNativeBinding(
          context.nativeBindingRoot,
        ),
      };
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function fromBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}

interface SeedFileDocument {
  readonly relPath: string;
  readonly documentPath: string;
  readonly replicaUpdate: string;
  readonly baseBytes: string;
  readonly hold?: CloudConvertWaitingCause;
  readonly deletedOnDisk?: boolean;
}

interface SeedFileStranded {
  readonly relPath: string;
  readonly hold: CloudConvertWaitingCause;
}

interface SeedFile {
  readonly documents: readonly SeedFileDocument[];
  readonly stranded: readonly SeedFileStranded[];
  readonly links: readonly { readonly relPath: string; readonly target: string }[];
}

async function inventory(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'inventory' }>,
): Promise<ConvertInventory> {
  const { project: brain } = request;
  if (brain.kind === 'folder') {
    const result = await context.modules.local.inventoryLocalBrainForCloud({
      contentDir: folderOf(brain),
      projectDir: brain.projectDir,
      maxFileBytes: request.maxFileBytes,
      ...binding(context),
    });
    return {
      ...inventorySummary(result),
      waiting: result.waiting,
      settings: result.settings,
    };
  }
  const result = await context.modules.named.inventoryNamedBrainForCloud({
    ...namedLocation(brain),
    ...nativeOnly(context),
  });
  return { ...inventorySummary(result), waiting: [], settings: result.settings };
}

type InventorySummary = Omit<ConvertInventory, 'settings' | 'waiting'>;

function inventorySummary(result: InventorySummary): InventorySummary {
  return {
    projectName: result.projectName,
    projectDescription: result.projectDescription,
    counts: result.counts,
    privateCommentsFromOthers: result.privateCommentsFromOthers,
    readOnlyPages: result.readOnlyPages,
    staysLocal: result.staysLocal,
    blockers: result.blockers,
  };
}

interface ExportedBrain {
  readonly manifest: BrainImportManifest;
  readonly batches: readonly BrainImportBatch[];
  readonly settings: ConvertExportSummary['settings'];
  readonly attachments: ConvertExportSummary['attachments'];
  readonly waiting: CloudConvertWaiting;
  readonly folder: {
    readonly seeds: readonly {
      readonly relPath: string;
      readonly documentPath: string;
      readonly replicaUpdate: Uint8Array;
      readonly baseBytes: Uint8Array;
      readonly hold?: CloudConvertWaitingCause;
      readonly deletedOnDisk?: boolean;
    }[];
    readonly stranded: readonly SeedFileStranded[];
    readonly links: readonly { readonly relPath: string; readonly target: string }[];
    readonly folderSyncFiles: ConvertExportSummary['folderSyncFiles'];
    readonly localOnlyAttachments: readonly string[];
    readonly keptAttachments: readonly string[];
  } | null;
}

async function writeAttachmentFiles(
  outDir: string,
  attachments: readonly {
    readonly relPath: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly contentType: string;
  }[],
): Promise<ConvertExportSummary['attachments']> {
  const directory = join(outDir, 'attachments');
  await mkdir(directory, { recursive: true });
  const written: ConvertExportSummary['attachments'][number][] = [];
  for (const [index, attachment] of attachments.entries()) {
    const absPath = join(directory, String(index).padStart(6, '0'));
    await writeFile(absPath, attachment.bytes, { mode: 0o600 });
    written.push({
      relPath: attachment.relPath,
      absPath,
      size: attachment.bytes.byteLength,
      sha256: attachment.sha256,
      contentType: attachment.contentType,
    });
  }
  return written;
}

async function exportFromSource(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'export' }>,
): Promise<ExportedBrain> {
  const { project: brain } = request;
  if (brain.kind === 'folder') {
    const exported = await context.modules.local.exportLocalBrainForCloud({
      contentDir: folderOf(brain),
      projectDir: brain.projectDir,
      ownerLocalIds: request.ownerLocalIds,
      include: request.include,
      maxFileBytes: request.maxFileBytes,
      ...binding(context),
    });
    return {
      manifest: exported.manifest,
      batches: exported.batches,
      settings: exported.settings,
      attachments: exported.attachments.map((attachment) => ({ ...attachment })),
      waiting: exported.waiting,
      folder: {
        seeds: exported.seeds,
        stranded: exported.stranded,
        links: exported.links,
        folderSyncFiles: exported.folderSyncFiles,
        localOnlyAttachments: exported.localOnlyAttachments,
        keptAttachments: exported.keptAttachments,
      },
    };
  }
  const exported = await context.modules.named.exportNamedBrainForCloud({
    ...namedLocation(brain),
    ownerLocalIds: request.ownerLocalIds,
    include: request.include,
    ...nativeOnly(context),
  });
  return {
    manifest: exported.manifest,
    batches: exported.batches,
    settings: exported.settings,
    attachments: await writeAttachmentFiles(request.outDir, exported.attachments),
    waiting: [],
    folder: null,
  };
}

function assetBytes(
  attachments: ConvertExportSummary['attachments'],
  folderSyncFiles: ConvertExportSummary['folderSyncFiles'],
): number {
  const sizes = new Map(attachments.map((attachment) => [attachment.sha256, attachment.size]));
  let total = 0;
  for (const size of sizes.values()) total += size;
  for (const file of folderSyncFiles) total += file.size;
  return total;
}

async function exportBrain(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'export' }>,
): Promise<ConvertExportSummary> {
  const exported = await exportFromSource(context, request);
  const { records, receipt } = context.modules;
  const storageBytes = {
    documentStorage: await receipt.measureImportedDocumentBytes(
      exported.manifest,
      exported.batches,
      resolvedNativeBinding(context),
    ),
    assetStorage: assetBytes(exported.attachments, exported.folder?.folderSyncFiles ?? []),
  };
  await mkdir(request.outDir, { recursive: true });
  const manifestFile = join(request.outDir, 'manifest.json');
  await writeFile(
    manifestFile,
    JSON.stringify(records.ImportManifestCodec.encode(exported.manifest)),
    { mode: 0o600 },
  );
  const batchFiles: string[] = [];
  for (const [index, batch] of exported.batches.entries()) {
    const batchNumber = index + 1;
    const file = join(request.outDir, `batch-${String(batchNumber).padStart(6, '0')}.json`);
    await writeFile(file, JSON.stringify(records.ImportBatchCodec.encode(batch)), { mode: 0o600 });
    batchFiles.push(file);
  }
  const folder = exported.folder;
  let seedFile: string | null = null;
  if (folder !== null) {
    const documents: SeedFileDocument[] = folder.seeds.map((seed) => ({
      relPath: seed.relPath,
      documentPath: seed.documentPath,
      replicaUpdate: toBase64(seed.replicaUpdate),
      baseBytes: toBase64(seed.baseBytes),
      ...(seed.hold === undefined ? {} : { hold: seed.hold }),
      ...(seed.deletedOnDisk === true ? { deletedOnDisk: true } : {}),
    }));
    seedFile = join(request.outDir, 'seed.json');
    const contents: SeedFile = { documents, stranded: folder.stranded, links: folder.links };
    await writeFile(seedFile, JSON.stringify(contents), { mode: 0o600 });
  }
  return {
    manifestFile,
    batchFiles,
    attachments: exported.attachments,
    folderSyncFiles: folder?.folderSyncFiles ?? [],
    localOnlyAttachments: folder?.localOnlyAttachments ?? [],
    keptAttachments: folder?.keptAttachments ?? [],
    seedFile,
    seedDocuments: folder?.seeds.length ?? 0,
    settings: exported.settings,
    waiting: exported.waiting,
    storageBytes,
  };
}

async function expectedReceipt(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'expected-receipt' }>,
): Promise<ConvertReceipt> {
  const { records, receipt } = context.modules;
  const manifest = records.ImportManifestCodec.parse(
    JSON.parse(await readFile(request.manifestFile, 'utf8')),
  );
  async function* batches() {
    for (const file of request.batchFiles)
      yield records.ImportBatchCodec.parse(JSON.parse(await readFile(file, 'utf8')));
  }
  return receipt.computeExpectedImportReceipt(manifest, batches(), {
    ownerSubject: request.ownerSubject,
    ...resolvedNativeBinding(context),
  });
}

async function seed(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'seed' }>,
): Promise<ConvertHostResults['seed']> {
  const parsed = JSON.parse(await readFile(request.seedFile, 'utf8')) as SeedFile;
  const result = await context.modules.daemon.seedImportedBinding({
    stateDir: request.stateDir,
    workspaceId: request.workspaceId,
    folder: request.folder,
    attemptId: request.attemptId,
    documents: parsed.documents.map((document) => ({
      relPath: document.relPath,
      documentPath: document.documentPath,
      replicaUpdate: fromBase64(document.replicaUpdate),
      baseBytes: fromBase64(document.baseBytes),
      ...(document.hold === undefined ? {} : { hold: document.hold }),
      ...(document.deletedOnDisk === true ? { deletedOnDisk: true } : {}),
    })),
    assets: request.assets.map((asset) => ({
      relPath: asset.relPath,
      sha256: asset.sha256,
      byteLength: asset.byteLength,
      ...(asset.assetId === null ? {} : { assetId: asset.assetId }),
    })),
    links: parsed.links,
    stranded: parsed.stranded,
    localOnly: request.localOnly,
    keptAttachments: request.keptAttachments,
  });
  const protectedPaths = new Set(result.stranded);
  const held = new Set(result.documents.held);
  return {
    seededDocuments: result.documents.seeded.length,
    seededAssets: result.assets.seeded.length,
    changedDocuments: result.documents.changedSinceSnapshot.length,
    held: result.documents.held,
    holdsNotCarried: parsed.documents
      .filter((document) => document.hold !== undefined && !held.has(document.relPath))
      .map((document) => document.relPath),
    notConnected: context.modules.local.notConnectedBySeed(result.documents),
    stranded: mergeCloudConvertWaiting(
      [],
      parsed.stranded
        .filter((file) => protectedPaths.has(file.relPath))
        .map((file) => ({ cause: file.hold, paths: [file.relPath] })),
    ),
  };
}

export async function handleConvertHostRequest(
  context: ConvertHostContext,
  request: ConvertHostRequest,
): Promise<unknown> {
  const { local, named } = context.modules;
  switch (request.kind) {
    case 'inventory':
      return inventory(context, request);
    case 'owner-ids': {
      const { project: brain } = request;
      const owner =
        brain.kind === 'folder'
          ? await local.readOwnerLocalIdsForCloud({
              projectDir: brain.projectDir,
              contentDir: folderOf(brain),
            })
          : await named.readNamedBrainOwnerLocalIdsForCloud(namedLocation(brain));
      return { ids: [...owner.ids] };
    }
    case 'mark': {
      const target = {
        projectUrl: request.projectUrl,
        cloudProjectId: request.cloudProjectId,
        attemptId: request.attemptId,
      };
      const { project: brain } = request;
      if (brain.kind === 'folder') {
        const options = { ...target, ...binding(context) };
        if (request.state === 'converting')
          await local.markBrainConverting(folderOf(brain), options);
        else await local.markBrainConverted(folderOf(brain), options);
      } else {
        const location = namedLocation(brain);
        const options = { brainsRoot: location.brainsRoot, ...target };
        if (request.state === 'converting')
          await named.markNamedBrainConverting(location.name, options);
        else await named.markNamedBrainConverted(location.name, options);
      }
      return null;
    }
    case 'clear': {
      const { project: brain } = request;
      if (brain.kind === 'folder')
        await local.clearBrainConversion(folderOf(brain), binding(context));
      else {
        const location = namedLocation(brain);
        await named.clearNamedBrainConversion(location.name, {
          brainsRoot: location.brainsRoot,
        });
      }
      return null;
    }
    case 'read-conversion': {
      const { project: brain } = request;
      const conversion =
        brain.kind === 'folder'
          ? await local.readBrainConversion(
              folderOf(brain),
              context.stateRoot === undefined ? {} : { stateRoot: context.stateRoot },
            )
          : await named.readNamedBrainConversion(namedLocation(brain).name, {
              brainsRoot: namedLocation(brain).brainsRoot,
            });
      return conversion === null
        ? null
        : {
            state: conversion.state,
            projectUrl: conversion.projectUrl,
            cloudProjectId: conversion.cloudProjectId,
            attemptId: conversion.attemptId,
          };
    }
    case 'export':
      return exportBrain(context, request);
    case 'expected-receipt':
      return expectedReceipt(context, request);
    case 'seed':
      return seed(context, request);
  }
}

function describeError(err: unknown): ConvertHostError {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return { name: err.name, message: err.message, code: typeof code === 'string' ? code : null };
  }
  return { name: 'Error', message: String(err), code: null };
}

export function setupConvertHost(deps: {
  readonly parentPort: ConvertHostParentPort;
  readonly loadModules: () => Promise<ConvertHostModules>;
  readonly nativeBindingRoot: string | undefined;
  readonly exit: (code: number) => void;
}): void {
  let modules: Promise<ConvertHostModules> | null = null;
  let running = 0;
  let shutdownRequested = false;
  const finishIfIdle = () => {
    if (shutdownRequested && running === 0) deps.exit(0);
  };
  deps.parentPort.on('message', (event) => {
    const message = event.data as ConvertHostIncoming;
    if (message?.type === 'shutdown') {
      shutdownRequested = true;
      finishIfIdle();
      return;
    }
    if (message?.type !== 'request') return;
    running++;
    modules ??= deps.loadModules();
    void modules
      .then((loaded) =>
        handleConvertHostRequest(
          {
            modules: loaded,
            nativeBindingRoot: message.nativeBindingRoot ?? deps.nativeBindingRoot,
          },
          message.request,
        ),
      )
      .then(
        (result) =>
          deps.parentPort.postMessage({ type: 'response', id: message.id, ok: true, result }),
        (err: unknown) =>
          deps.parentPort.postMessage({
            type: 'response',
            id: message.id,
            ok: false,
            error: describeError(err),
          }),
      )
      .finally(() => {
        running--;
        finishIfIdle();
      });
  });
}

function electronNativeBindingRoot(): string | undefined {
  if (!process.versions.electron) return undefined;
  const require = createRequire(import.meta.url);
  return resolve(
    dirname(require.resolve('@inkeep/openknowledge-sqlite-storage/db/native-binding')),
    '../../native',
  );
}

if ((process as NodeJS.Process & { parentPort?: unknown }).parentPort) {
  excludeWorkingDirectoryFromProgramLookup();
  setupConvertHost({
    parentPort: (process as NodeJS.Process & { parentPort: ConvertHostParentPort }).parentPort,
    loadModules: async () => ({
      local: await import('@inkeep/openknowledge-local-brain'),
      named: await import('@inkeep/openknowledge-node-sqlite-host/cloud-conversion'),
      daemon: await import('@inkeep/openknowledge-daemon'),
      receipt: await import('@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt'),
      records: await import('@inkeep/openknowledge-sqlite-storage/brain-import/records'),
      binding: await import('@inkeep/openknowledge-sqlite-storage/db/native-binding'),
    }),
    nativeBindingRoot: electronNativeBindingRoot(),
    exit: (code) => process.exit(code),
  });
}
