import { randomUUID } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import {
  lstat,
  mkdir,
  rename as nodeRename,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
  open,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { type AtomicWriteFsAdapter, filesystemIdentity } from '@inkeep/openknowledge-core/server';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { carriedMode, FILE_PERMISSION_BITS } from './asset-model.ts';
import { ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import {
  crossWith,
  type EffectGate,
  type SafetyGrant,
  type SafetyPermit,
} from './binding-safety/safety-model.ts';
import type { DocKey, Settlement } from './custody-store.ts';
import { isErrno } from './errno.ts';
import { messageOf } from './error-message.ts';
import {
  isSamePath,
  isWithinFolder,
  resolveWriteTargetWithinFolder,
  WriteEscapeError,
} from './folder-escape.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import {
  equalPublicationBytes,
  equalPublishedFiles,
  type FileObservation,
  isMissingFile,
  type PublicationAccounting,
  PublicationFileError,
  type PublicationHoldReason,
  type PublicationRecord,
  type PublicationSourceRemoval,
  type PublishedFile,
  publicationArtifactPath,
  readPublicationFile,
} from './publication.ts';

export type {
  PublicationAccounting,
  PublicationHoldReason,
  PublishedFile,
} from './publication.ts';

import { HOST_NAME_RULES, type HostNameRules } from './windows-names.ts';

const encoder = new TextEncoder();
const SETTLED_READ_ATTEMPTS = 3;

export interface OwnedPublicationLink {
  readonly publicationId: string;
  readonly source: 'stage' | 'capture';
  readonly destinationPath: string;
  readonly fileIdentity: string;
}

type RetirementPolicy =
  | { readonly cleanIncoming?: boolean; readonly confirmedSave?: never; readonly grant?: never }
  | { readonly cleanIncoming?: never; readonly confirmedSave?: boolean; readonly grant?: never }
  | { readonly cleanIncoming?: never; readonly confirmedSave?: never; readonly grant: SafetyGrant };

export type PublicationExchangePurpose = 'publish' | 'restore';

export interface PublicationExchange {
  supports(target: string, purpose: PublicationExchangePurpose): Promise<boolean>;
  swap(from: string, to: string, purpose: PublicationExchangePurpose): Promise<boolean>;
}

export interface PublicationLinkReplace {
  supports(target: string, purpose: PublicationExchangePurpose): Promise<boolean>;
  link(target: string, aside: string, owned: OwnedPublicationLink): Promise<boolean>;
  replace(
    from: string,
    to: string,
    owned: OwnedPublicationLink,
    beforeRename?: () => void,
  ): Promise<boolean>;
}

export interface PublicationFsAdapter extends AtomicWriteFsAdapter {
  publish?(from: string, to: string): Promise<void>;
  unlink?(path: string, ownedPair?: OwnedPublicationLink): Promise<void>;
  sync?(path: string): Promise<void>;
  readonly exchange?: PublicationExchange;
  readonly linkReplace?: PublicationLinkReplace;
}

export const daemonFsAdapter: PublicationFsAdapter = {
  writeFile: (path, content, opts) =>
    nodeWriteFile(path, content, { ...opts, flag: 'wx', flush: true }),
  rename: (from, to) => nodeRename(from, to),
  publish: async (from, to) => {
    publishFile(from, to, false);
  },
};

async function underFile(folder: string): Promise<boolean> {
  try {
    const entry = await lstat(folder);
    return !entry.isDirectory() && !entry.isSymbolicLink();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      if (error.code === 'ENOTDIR') return true;
      if (error.code === 'ENOENT') return false;
    }
    throw error;
  }
}

export interface MaterializeInput {
  readonly key: DocKey;
  readonly relPath: string;
  readonly absPath: string;
  readonly content: string;
  readonly replicaUpdate: Uint8Array;
  readonly seq: number;
  readonly accountedBytes: Uint8Array | null;
  readonly sourceRemoval?: Omit<PublicationSourceRemoval, 'completed'>;
  readonly executable?: boolean;
  readonly cleanIncoming?: boolean;
}

interface ArtifactPaths {
  readonly draft: string;
  readonly stage: string;
  readonly capture: string;
}

interface UnaccountedVersion {
  readonly reason: PublicationHoldReason;
  readonly bytes: Uint8Array | null;
}

interface CreatedMode {
  readonly executable?: boolean;
}

export interface HeldPublication {
  readonly kind: 'held';
  readonly publicationId: string;
  readonly seq: number;
  readonly relPath: string;
  readonly reason: PublicationHoldReason;
  readonly base: Uint8Array | null;
  readonly local: Uint8Array | null;
  readonly incoming: Uint8Array;
  readonly retainedPath: string | null;
  readonly publishedFile: PublishedFile | null;
}

interface RecoveredPublicationFields extends CreatedMode {
  readonly kind: 'recovered';
  readonly publicationId: string;
  readonly seq: number;
  readonly relPath: string;
  readonly base: Uint8Array | null;
  readonly incoming: Uint8Array;
}

type RecoveredFileState =
  | { readonly state: 'published'; readonly file: PublishedFile }
  | { readonly state: 'restored'; readonly file: PublishedFile }
  | { readonly state: 'untouched'; readonly file: PublishedFile | null };

export type RecoveredPublication = RecoveredPublicationFields & RecoveredFileState;

export type MaterializeResult =
  | ({ readonly kind: 'settled'; readonly file: PublishedFile } & CreatedMode)
  | HeldPublication
  | RecoveredPublication;

export interface MaterializerConfig {
  readonly boundFolder: string;
  readonly custody: MaterializationCustody;
  readonly fsAdapter?: PublicationFsAdapter;
  readonly ensureDirectory?: (path: string) => Promise<void>;
  readonly ownDirectory?: (absDir: string) => void;
  readonly onReplaced?: (absPath: string) => void;
  readonly onStaged?: (
    relPath: string,
    file: FileObservation,
    capturePath: string,
  ) => (() => void) | undefined;
  readonly safety?: EffectGate;
  readonly hostNames?: HostNameRules;
  readonly assertAdmitted?: (relPath: string) => void;
  readonly platform?: NodeJS.Platform;
  readonly logger?: Pick<DaemonLogger, 'warn'>;
}

export interface MaterializationCustody {
  commitReplicaPhase(settlement: Settlement): void | Promise<void>;
  commitBase(
    key: DocKey,
    seq: number,
    baseBytes: Uint8Array,
    observedFile: FileObservation,
  ): boolean | Promise<boolean>;
  readPublication(key: DocKey): PublicationRecord | null | Promise<PublicationRecord | null>;
  writePublication(key: DocKey, record: PublicationRecord): void | Promise<void>;
  clearPublication(key: DocKey, publicationId: string): boolean | Promise<boolean>;
  captureFile(
    key: DocKey,
    relPath: string,
    bytes: Uint8Array,
    reason: string,
  ): void | Promise<void>;
}

class PublicationAdmissionRefused extends Error {
  readonly refusal: unknown;

  constructor(refusal: unknown) {
    super('Publication suspended by folder sync admission');
    this.refusal = refusal;
  }
}

export class Materializer {
  readonly #assertAdmitted: ((relPath: string) => void) | undefined;
  readonly #boundFolder: string;
  readonly #custody: MaterializationCustody;
  readonly #fs: PublicationFsAdapter;
  readonly #ensureDirectory: (path: string) => Promise<void>;
  readonly #ownDirectory: ((absDir: string) => void) | undefined;
  readonly #onReplaced: ((absPath: string) => void) | undefined;
  readonly #onStaged:
    | ((relPath: string, file: FileObservation, capturePath: string) => (() => void) | undefined)
    | undefined;
  readonly #safety: EffectGate | undefined;
  readonly #hostNames: HostNameRules;
  readonly #keepsModes: boolean;
  readonly #log: Pick<DaemonLogger, 'warn'>;

  constructor(config: MaterializerConfig) {
    this.#assertAdmitted = config.assertAdmitted;
    this.#boundFolder = config.boundFolder;
    this.#custody = config.custody;
    this.#fs = config.fsAdapter ?? daemonFsAdapter;
    this.#ensureDirectory =
      config.ensureDirectory ??
      (async (path) => {
        await mkdir(path, { recursive: true });
      });
    this.#ownDirectory = config.ownDirectory;
    this.#onReplaced = config.onReplaced;
    this.#onStaged = config.onStaged;
    this.#safety = config.safety;
    this.#log = config.logger ?? getDaemonLogger('materializer');
    this.#hostNames = config.hostNames ?? HOST_NAME_RULES;
    this.#keepsModes = (config.platform ?? process.platform) !== 'win32';
  }

  #landing(relPath: string, cleanIncoming = false, grant?: SafetyGrant): SafetyPermit | undefined {
    return this.#safety?.require(
      'local-landing',
      { relPath, ...(cleanIncoming && { cleanIncoming: true }) },
      { grant },
    );
  }

  async #prepareDirectory(permit: SafetyPermit | undefined, absDir: string): Promise<void> {
    if (permit === undefined) await this.#ensureDirectory(absDir);
    else {
      this.#ownDirectory?.(absDir);
      await ensureDirectoryInRoot(permit, this.#boundFolder, absDir);
    }
  }

  async materialize(input: MaterializeInput): Promise<MaterializeResult> {
    if (
      !isWithinFolder(input.absPath, this.#boundFolder) ||
      !isSamePath(resolve(input.absPath), this.#target(input.relPath))
    )
      throw new WriteEscapeError(input.relPath, 'path-traversal');
    const permit = this.#landing(input.relPath, input.cleanIncoming === true);
    const existing = await this.#custody.readPublication(input.key);
    if (existing !== null)
      return this.#runAdmitted(
        input.key,
        existing,
        () => this.#recover(input.key, existing, permit),
        permit,
      );
    this.#assertAdmitted?.(input.relPath);
    const incomingBytes = encoder.encode(input.content);
    await this.#custody.commitReplicaPhase({
      key: input.key,
      seq: input.seq,
      replicaUpdate: input.replicaUpdate,
      baseBytes: incomingBytes,
    });
    const record: PublicationRecord = {
      version: 2,
      id: randomUUID(),
      seq: input.seq,
      relPath: input.relPath,
      accountedBytes: input.accountedBytes,
      incomingBytes,
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval:
        input.sourceRemoval === undefined ? null : { ...input.sourceRemoval, completed: false },
      ...(input.executable === undefined ? {} : { executable: input.executable }),
      shortArtifactNames: true,
      phase: 'prepared',
      holdReason: null,
    };
    await this.#custody.writePublication(input.key, record);
    let releaseCapture: (() => void) | undefined;
    try {
      return await this.#runAdmitted(
        input.key,
        record,
        () =>
          this.#materializePrepared(input, record, permit, (release) => {
            releaseCapture = release;
          }),
        permit,
      );
    } finally {
      if (typeof releaseCapture === 'function') releaseCapture();
    }
  }

  async #materializePrepared(
    input: MaterializeInput,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    registerCaptureRelease: (release: (() => void) | undefined) => void,
  ): Promise<MaterializeResult> {
    const incomingBytes = record.incomingBytes;
    const paths = this.#paths(record);
    this.#checkAdmission(record);
    await this.#prepareDirectory(permit, dirname(paths.target));
    this.#checkAdmission(record);
    await crossWith(permit, () => this.#fs.writeFile(paths.draft, incomingBytes, { mode: 0o644 }));
    try {
      await this.#publish(paths.draft, paths.stage, record, permit);
    } catch (error) {
      await crossWith(permit, () => this.#unlinkIfPresent(paths.draft, record));
      throw error;
    }
    const staged = await this.#read(record, paths.stage);
    if (staged === null || !equalPublicationBytes(staged.bytes, incomingBytes))
      throw new Error('Staged publication differs from its candidate');
    record = { ...record, stagedIdentity: staged.fileIdentity };
    await this.#custody.writePublication(input.key, record);
    registerCaptureRelease(this.#onStaged?.(input.relPath, staged, paths.capture));
    const replaceable = await this.#replaceable(record);
    const exchanged =
      replaceable === null ? null : await this.#exchangeIntoPlace(record, replaceable, permit);
    let linked = false;
    if (exchanged === null) {
      ({ record, linked } = await this.#linkAside(input.key, record, replaceable, permit));
      if (!linked) {
        try {
          const current = this.#paths(record);
          this.#checkAdmission(record);
          await crossWith(permit, () => this.#fs.rename(current.target, current.capture));
        } catch (error) {
          if (!isMissingFile(error)) throw error;
        }
      }
    }
    let retained =
      exchanged === null ? await this.#read(record, paths.capture) : exchanged.retained;
    record = {
      ...record,
      phase: 'captured',
      displacedBytes: retained?.bytes ?? null,
      displacedIdentity: retained?.fileIdentity ?? null,
    };
    await this.#custody.writePublication(input.key, record);
    if (!equalPublicationBytes(record.displacedBytes, record.accountedBytes)) {
      if (linked) await this.#normalizeOwnedLinks(input.key, record, permit);
      return this.#hold(input.key, record, 'unaccounted-file', record.displacedBytes, permit);
    }
    if (exchanged === null) {
      try {
        const mode = await this.#publishedMode(
          record,
          paths.stage,
          paths.capture,
          retained,
          permit,
        );
        if (mode !== null) await this.#chmodStaged(record, paths.stage, mode, permit);
        await this.#verifyStaged(record, paths.stage);
        if (!linked) await this.#publish(paths.stage, paths.target, record, permit);
        else if (!(await this.#replaceLinked(record, permit)))
          await this.#replaceInTwoSteps(input.key, record, permit);
      } catch (error) {
        if (error instanceof PublicationAdmissionRefused) throw error;
        const current = await this.#read(record, paths.target);
        if (linked && current !== null && current.fileIdentity === record.displacedIdentity) {
          await this.#normalizeOwnedLinks(input.key, record, permit).catch((cleanup: unknown) => {
            this.#log.warn(
              { relPath: record.relPath, error: messageOf(cleanup) },
              'Left a second name on the page because removing it after a failed replacement failed',
            );
          });
          throw error;
        }
        if (current !== null && !this.#isPublished(current, record))
          return this.#hold(input.key, record, 'destination-recreated', current.bytes, permit);
        if (current === null) {
          const recovered = await this.#recover(input.key, record, permit);
          if (recovered.kind === 'held') return recovered;
        }
        throw error;
      }
      if (linked) {
        retained = await this.#read(record, paths.capture);
        if (retained !== null && !equalPublicationBytes(retained.bytes, record.accountedBytes)) {
          await this.#linkBack(input.key, record, permit);
          return this.#hold(
            input.key,
            record,
            'retained-file-changed',
            retained.bytes,
            permit,
            'leave',
          );
        }
      }
    }
    const landed = await this.#readSettled(record, paths.target);
    record = {
      ...record,
      phase: 'published',
      publicationSucceeded: true,
      ...(landed !== null &&
        equalPublicationBytes(landed.bytes, incomingBytes) && {
          stagedIdentity: landed.fileIdentity,
        }),
    };
    await this.#custody.writePublication(input.key, record);
    const remaining = await this.#read(record, paths.capture);
    if (remaining !== null && !equalPublishedFiles(remaining, retained))
      await this.#custody.captureFile(
        input.key,
        record.relPath,
        remaining.bytes,
        'retained-file-changed',
      );
    if (!equalPublicationBytes(remaining?.bytes ?? null, record.accountedBytes))
      return this.#hold(
        input.key,
        record,
        'retained-file-changed',
        remaining?.bytes ?? null,
        permit,
      );
    const current = await this.#readSettled(record, paths.target);
    if (current === null || !this.#isPublished(current, record))
      return this.#hold(input.key, record, 'destination-recreated', current?.bytes ?? null, permit);
    await this.#removeOwned(input.key, record, current, permit);
    this.#checkAdmission(record);
    if (
      !(await crossWith(permit, () =>
        this.#custody.commitBase(input.key, input.seq, incomingBytes, current),
      ))
    )
      throw new Error('Materialization custody refused the completed revision');
    await this.#clear(input.key, record.id);
    this.#onReplaced?.(paths.target);
    return { kind: 'settled', file: current, ...this.#createdMode(record) };
  }

  async #replaceable(record: PublicationRecord): Promise<PublishedFile | null> {
    if (this.#fs.exchange === undefined && this.#fs.linkReplace === undefined) return null;
    const current = await this.#read(record, this.#paths(record).target);
    return current !== null && equalPublicationBytes(current.bytes, record.accountedBytes)
      ? current
      : null;
  }

  async #linkAside(
    key: DocKey,
    record: PublicationRecord,
    current: PublishedFile | null,
    permit: SafetyPermit | undefined,
  ): Promise<{ readonly record: PublicationRecord; readonly linked: boolean }> {
    const linkReplace = this.#fs.linkReplace;
    if (linkReplace === undefined || current === null) return { record, linked: false };
    const paths = this.#paths(record);
    if (!(await linkReplace.supports(paths.target, 'publish'))) return { record, linked: false };
    const planned: PublicationRecord = { ...record, displacedIdentity: current.fileIdentity };
    await this.#custody.writePublication(key, planned);
    this.#checkAdmission(planned);
    const linked = await crossWith(permit, () =>
      linkReplace.link(
        paths.target,
        paths.capture,
        this.#owned(planned, 'capture', current.fileIdentity),
      ),
    );
    return { record: planned, linked };
  }

  async #replaceLinked(
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
  ): Promise<boolean> {
    const linkReplace = this.#fs.linkReplace;
    const identity = record.displacedIdentity;
    if (linkReplace === undefined || identity === null)
      throw new Error('Linked publication lost its displaced file');
    const paths = this.#paths(record);
    const page = await this.#identity(paths.target);
    if ((await this.#identity(paths.capture)) !== identity || (page !== null && page !== identity))
      throw new Error('Publication target changed before its replacement');
    if (page !== null) {
      this.#checkAdmission(record);
      try {
        return await crossWith(permit, () =>
          linkReplace.replace(paths.stage, paths.target, this.#owned(record, 'capture', identity)),
        );
      } catch (error) {
        if (
          error instanceof PublicationAdmissionRefused ||
          (await this.#identity(paths.target)) !== null ||
          (await this.#identity(paths.capture)) !== identity
        )
          throw error;
      }
    }
    await this.#publish(paths.stage, paths.target, record, permit);
    return true;
  }

  async #replaceInTwoSteps(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    const paths = this.#paths(record);
    await this.#normalizeOwnedLinks(key, record, permit);
    if (
      (await this.#identity(paths.capture)) !== null ||
      (await this.#identity(paths.target)) !== record.displacedIdentity
    )
      throw new Error('Publication target changed before its replacement');
    this.#checkAdmission(record);
    await crossWith(permit, () => this.#fs.rename(paths.target, paths.capture));
    await this.#publish(paths.stage, paths.target, record, permit);
  }

  #owned(
    record: PublicationRecord,
    source: OwnedPublicationLink['source'],
    fileIdentity: string,
  ): OwnedPublicationLink {
    return {
      publicationId: record.id,
      source,
      destinationPath: this.#paths(record).target,
      fileIdentity,
    };
  }

  async #exchangeIntoPlace(
    record: PublicationRecord,
    current: PublishedFile,
    permit: SafetyPermit | undefined,
  ): Promise<{ readonly retained: PublishedFile | null } | null> {
    const exchange = this.#fs.exchange;
    if (exchange === undefined) return null;
    const paths = this.#paths(record);
    if (!(await exchange.supports(paths.target, 'publish'))) return null;
    const mode = await this.#publishedMode(record, paths.stage, paths.target, current, permit);
    if (mode !== null) await this.#chmodStaged(record, paths.stage, mode, permit);
    await this.#verifyStaged(record, paths.stage);
    this.#checkAdmission(record);
    await crossWith(permit, () => this.#fs.rename(paths.stage, paths.capture));
    let swapped: boolean;
    try {
      this.#checkAdmission(record);
      swapped = await crossWith(permit, () =>
        exchange.swap(paths.capture, paths.target, 'publish'),
      );
    } catch (error) {
      if (error instanceof PublicationAdmissionRefused) throw error;
      await this.#unparkStaged(record, permit);
      if ((await this.#read(record, paths.target)) === null) return null;
      throw error;
    }
    if (swapped) {
      const retained = await this.#read(record, paths.capture);
      if (retained?.fileIdentity !== record.stagedIdentity) return { retained };
    }
    await this.#unparkStaged(record, permit);
    return null;
  }

  async #verifyStaged(record: PublicationRecord, stage: string): Promise<void> {
    const staged = await this.#read(record, stage);
    if (
      staged === null ||
      staged.fileIdentity !== record.stagedIdentity ||
      !equalPublicationBytes(staged.bytes, record.incomingBytes)
    )
      throw new Error('Staged publication differs from its candidate');
  }

  async #unparkStaged(
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked' = 'checked',
  ): Promise<void> {
    if (record.stagedIdentity === null) return;
    const paths = this.#paths(record);
    if ((await this.#identity(paths.capture)) !== record.stagedIdentity) return;
    const parked =
      admission === 'checked'
        ? await this.#read(record, paths.capture)
        : await readPublicationFile(paths.capture);
    if (
      parked === null ||
      parked.fileIdentity !== record.stagedIdentity ||
      !equalPublicationBytes(parked.bytes, record.incomingBytes)
    )
      return;
    if (admission === 'checked') this.#checkAdmission(record);
    await crossWith(permit, () => this.#fs.rename(paths.capture, paths.stage));
  }

  async #swapBack(
    exchange: PublicationExchange,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked',
  ): Promise<void> {
    const paths = this.#paths(record);
    let swapped = false;
    try {
      if (admission === 'checked') this.#checkAdmission(record);
      swapped = await crossWith(permit, () =>
        exchange.swap(paths.capture, paths.target, 'restore'),
      );
    } catch (error) {
      if (error instanceof PublicationAdmissionRefused) throw error;
      const current = await readPublicationFile(paths.target);
      if (current === null || !this.#isPublished(current, record)) throw error;
      this.#log.warn(
        { relPath: record.relPath, error: messageOf(error) },
        'Left the candidate on the page because swapping the changed file back failed',
      );
      return;
    }
    if (swapped) return this.#unparkStaged(record, permit, admission);
    this.#log.warn(
      { relPath: record.relPath },
      'Left the candidate on the page because the volume refused to swap the changed file back',
    );
  }

  async #putBack(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked' = 'checked',
  ): Promise<void> {
    const target = this.#paths(record).target;
    const refusals: string[] = [];
    const offered = async (adapter: PublicationExchange | PublicationLinkReplace) => {
      try {
        return await adapter.supports(target, 'restore');
      } catch (error) {
        refusals.push(messageOf(error));
        return false;
      }
    };
    const exchange = this.#fs.exchange;
    if (exchange !== undefined && (await offered(exchange)))
      return this.#swapBack(exchange, record, permit, admission);
    const linkReplace = this.#fs.linkReplace;
    if (linkReplace !== undefined && (await offered(linkReplace)))
      return this.#linkBack(key, record, permit, admission);
    this.#log.warn(
      { relPath: record.relPath, ...(refusals.length === 0 ? {} : { error: refusals.join('; ') }) },
      'Left the candidate on the page because neither a swap nor a link could put the changed file back',
    );
  }

  async #linkBack(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked' = 'checked',
  ): Promise<void> {
    const linkReplace = this.#fs.linkReplace;
    const identity = record.stagedIdentity;
    if (linkReplace === undefined || identity === null) return;
    const paths = this.#paths(record);
    const candidate = this.#owned(record, 'stage', identity);
    const admit = () => {
      if (admission === 'checked') this.#checkAdmission(record);
    };
    let replaced = false;
    let failure: unknown;
    try {
      admit();
      if (await crossWith(permit, () => linkReplace.link(paths.target, paths.stage, candidate))) {
        admit();
        replaced = await crossWith(permit, () =>
          linkReplace.replace(paths.capture, paths.target, candidate),
        );
      }
    } catch (error) {
      if (error instanceof PublicationAdmissionRefused) throw error;
      failure = error;
    }
    if (replaced) return this.#keepChangedStage(key, record, permit, admission);
    await this.#normalizeOwnedLinks(key, record, permit, admission);
    this.#log.warn(
      {
        relPath: record.relPath,
        ...(failure === undefined ? {} : { error: messageOf(failure) }),
      },
      (await this.#identity(paths.target)) === identity
        ? 'Left the candidate on the page because putting the changed file back failed'
        : 'Left the changed file at its capture name because the page changed while it was put back',
    );
  }

  async #keepChangedStage(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked' = 'checked',
  ): Promise<void> {
    if (record.stagedIdentity === null) return;
    const paths = this.#paths(record);
    let parked: PublishedFile | null;
    try {
      parked =
        admission === 'checked'
          ? await this.#readSettled(record, paths.stage)
          : await readPublicationFile(paths.stage);
    } catch (error) {
      if (error instanceof PublicationAdmissionRefused) throw error;
      this.#log.warn(
        { relPath: record.relPath, error: messageOf(error) },
        'Left a changed candidate at its stage name because it was still changing',
      );
      return;
    }
    if (
      parked === null ||
      parked.fileIdentity !== record.stagedIdentity ||
      equalPublicationBytes(parked.bytes, record.incomingBytes)
    )
      return;
    await this.#custody.captureFile(key, record.relPath, parked.bytes, 'retained-file-changed');
    if (await this.#exists(paths.capture)) return;
    try {
      if (admission === 'checked') this.#checkAdmission(record);
      await crossWith(permit, () => this.#fs.rename(paths.stage, paths.capture));
    } catch (error) {
      if (error instanceof PublicationAdmissionRefused) throw error;
      this.#log.warn(
        { relPath: record.relPath, error: messageOf(error) },
        'Left a changed candidate at its stage name because moving it to the capture name failed',
      );
    }
  }

  async #identity(path: string): Promise<string | null> {
    try {
      return filesystemIdentity(await lstat(path, { bigint: true }));
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  async #publishedMode(
    record: PublicationRecord,
    stage: string,
    capture: string,
    retained: PublishedFile | null,
    permit: SafetyPermit | undefined,
  ): Promise<number | null> {
    if (!this.#keepsModes) return null;
    if (retained === null && record.executable !== true) return null;
    this.#checkAdmission(record);
    if (retained === null)
      return carriedMode(
        Number((await crossWith(permit, () => lstat(stage))).mode) & FILE_PERMISSION_BITS,
        true,
      );
    return Number((await crossWith(permit, () => lstat(capture))).mode) & FILE_PERMISSION_BITS;
  }

  async #chmodStaged(
    record: PublicationRecord,
    stage: string,
    mode: number,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    this.#checkAdmission(record);
    const handle = await crossWith(permit, () =>
      open(stage, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)),
    );
    try {
      const staged = await crossWith(permit, () => handle.stat({ bigint: true }));
      if (`${staged.dev}:${staged.ino}` !== record.stagedIdentity)
        throw new Error('Staged publication differs from its candidate');
      await crossWith(permit, () => handle.chmod(mode));
    } finally {
      await handle.close();
    }
  }

  #createdMode(record: PublicationRecord): CreatedMode {
    return this.#keepsModes && record.displacedIdentity === null
      ? { executable: record.executable === true }
      : {};
  }

  async recover(key: DocKey): Promise<HeldPublication | RecoveredPublication | null> {
    const record = await this.#custody.readPublication(key);
    if (record === null) return null;
    const permit = this.#landing(record.relPath);
    return this.#runAdmitted(key, record, () => this.#recover(key, record, permit), permit);
  }

  async retirePublication(
    key: DocKey,
    accounting: PublicationAccounting,
    options: RetirementPolicy = {},
  ): Promise<HeldPublication | null> {
    const record = await this.#custody.readPublication(key);
    if (record === null || record.id !== accounting.publicationId)
      throw new Error('Publication ownership changed before retirement');
    const permit = this.#landing(
      record.relPath,
      options.cleanIncoming === true || options.confirmedSave === true,
      options.grant,
    );
    return this.#runAdmitted(
      key,
      record,
      () =>
        this.#retirePublication(key, record, accounting, permit, options.confirmedSave === true),
      permit,
    );
  }

  async retirePublicationLeavingTarget(
    key: DocKey,
    accounting: Omit<PublicationAccounting, 'destination'>,
  ): Promise<UnaccountedVersion | null> {
    const record = await this.#custody.readPublication(key);
    if (record === null || record.id !== accounting.publicationId)
      throw new Error('Publication ownership changed before retirement');
    const permit = this.#landing(record.relPath);
    return this.#runAdmitted(
      key,
      record,
      () => this.#retireLeavingTarget(key, record, accounting, permit),
      permit,
    );
  }

  async #retireLeavingTarget(
    key: DocKey,
    record: PublicationRecord,
    accounting: Omit<PublicationAccounting, 'destination'>,
    permit: SafetyPermit | undefined,
  ): Promise<UnaccountedVersion | null> {
    const paths = (await underFile(join(this.#boundFolder, dirname(record.relPath))))
      ? null
      : this.#artifactPaths(record);
    const unaccounted = await this.#unaccountedVersion(
      key,
      record,
      accounting.versions,
      paths?.capture ?? null,
    );
    if (unaccounted !== null) return unaccounted;
    if (paths !== null) await this.#removeArtifacts(key, record, paths, permit);
    await this.#withdrawSourceRemoval(key, accounting.publicationId);
    await this.#clear(key, accounting.publicationId);
    return null;
  }

  async #withdrawSourceRemoval(key: DocKey, publicationId: string): Promise<void> {
    const current = await this.#custody.readPublication(key);
    if (current === null || current.id !== publicationId)
      throw new Error('Publication ownership changed before completion');
    if (current.sourceRemoval?.completed === false)
      await this.#custody.writePublication(key, {
        ...current,
        sourceRemoval: { ...current.sourceRemoval, completed: true },
      });
  }

  async #retirePublication(
    key: DocKey,
    record: PublicationRecord,
    accounting: PublicationAccounting,
    permit: SafetyPermit | undefined,
    confirmedSave: boolean,
  ): Promise<HeldPublication | null> {
    const checkDestination = async (file: PublishedFile | null) => {
      if (equalPublishedFiles(file, accounting.destination)) return null;
      if (!confirmedSave)
        return this.#hold(key, record, 'destination-recreated', file?.bytes ?? null, permit);
      if (file !== null)
        await this.#custody.captureFile(key, record.relPath, file.bytes, 'publication-save');
      return null;
    };
    const paths = this.#paths(record);
    const currentHold = await checkDestination(await this.#readSettled(record, paths.target));
    if (currentHold !== null) return currentHold;
    const unaccounted = await this.#unaccountedVersion(
      key,
      record,
      accounting.versions,
      paths.capture,
    );
    if (unaccounted !== null)
      return this.#hold(key, record, unaccounted.reason, unaccounted.bytes, permit);
    const latestHold = await checkDestination(await this.#readSettled(record, paths.target));
    if (latestHold !== null) return latestHold;
    await this.#removeOwned(key, record, null, permit);
    await this.#clear(key, accounting.publicationId);
    return null;
  }

  async #unaccountedVersion(
    key: DocKey,
    record: PublicationRecord,
    versions: PublicationAccounting['versions'],
    capture: string | null,
  ): Promise<UnaccountedVersion | null> {
    const accounted = (bytes: Uint8Array | null) =>
      equalPublicationBytes(bytes, record.accountedBytes) ||
      versions.some((version) => equalPublicationBytes(bytes, version));
    const retained =
      capture === null
        ? null
        : await this.#readAndCapture(key, record, capture, 'publication-retirement');
    if (retained !== null && !accounted(retained.bytes))
      return { reason: 'retained-file-changed', bytes: retained.bytes };
    if (
      record.phase !== 'prepared' &&
      record.displacedBytes !== null &&
      !accounted(record.displacedBytes)
    )
      return { reason: 'unaccounted-file', bytes: record.displacedBytes };
    if (record.phase === 'held' && !accounted(record.localBytes))
      return { reason: record.holdReason, bytes: record.localBytes };
    return null;
  }

  async #recover(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
  ): Promise<HeldPublication | RecoveredPublication> {
    const paths = this.#paths(record);
    await this.#unparkStaged(record, permit);
    let retained = await this.#readAndCapture(key, record, paths.capture, 'publication-recovery');
    if (record.phase === 'prepared' && retained !== null) {
      record = {
        ...record,
        phase: 'captured',
        displacedBytes: retained.bytes,
        displacedIdentity: retained.fileIdentity,
      };
      await this.#custody.writePublication(key, record);
    }
    await this.#normalizeOwnedLinks(key, record, permit);
    await this.#keepChangedStage(key, record, permit);
    retained = await this.#readAndCapture(key, record, paths.capture, 'publication-recovery');
    if (retained !== null && !equalPublicationBytes(retained.bytes, record.accountedBytes))
      return this.#hold(key, record, 'retained-file-changed', retained.bytes, permit);
    if (record.phase === 'held')
      return this.#hold(key, record, record.holdReason, record.localBytes, permit);
    if (
      record.phase !== 'prepared' &&
      !equalPublicationBytes(record.displacedBytes, record.accountedBytes)
    )
      return this.#hold(key, record, 'unaccounted-file', record.displacedBytes, permit);
    let current = await this.#readAndCapture(key, record, paths.target, 'publication-recovery');
    if (current !== null && this.#isPublished(current, record))
      return this.#recovered(record, { state: 'published', file: current });
    if (record.publicationSucceeded)
      return this.#hold(key, record, 'destination-recreated', current?.bytes ?? null, permit);
    if (current === null && retained !== null) {
      try {
        await this.#publish(paths.capture, paths.target, record, permit);
      } catch (error) {
        current = await this.#readAndCapture(key, record, paths.target, 'publication-recovery');
        if (current === null) throw error;
        if (!equalPublicationBytes(current.bytes, record.accountedBytes))
          return this.#hold(key, record, 'destination-recreated', current.bytes, permit);
      }
      await this.#normalizeOwnedLinks(key, record, permit);
      current = await this.#readAndCapture(key, record, paths.target, 'publication-recovery');
      if (current !== null && equalPublicationBytes(current.bytes, record.accountedBytes))
        return this.#recovered(record, { state: 'restored', file: current });
      return this.#hold(key, record, 'retained-file-changed', current?.bytes ?? null, permit);
    }
    if (equalPublicationBytes(current?.bytes ?? null, record.accountedBytes))
      return this.#recovered(record, { state: 'untouched', file: current });
    return this.#hold(key, record, 'recovery-required', current?.bytes ?? null, permit);
  }

  #recovered(record: PublicationRecord, recovered: RecoveredFileState): RecoveredPublication {
    return {
      kind: 'recovered',
      publicationId: record.id,
      seq: record.seq,
      relPath: record.relPath,
      ...recovered,
      ...(recovered.state === 'published' ? this.#createdMode(record) : {}),
      base: record.accountedBytes,
      incoming: record.incomingBytes,
    };
  }

  async #hold(
    key: DocKey,
    record: PublicationRecord,
    reason: PublicationHoldReason,
    local: Uint8Array | null,
    permit: SafetyPermit | undefined,
    restore: 'put-back' | 'leave' = 'put-back',
  ): Promise<HeldPublication> {
    if (local !== null) await this.#custody.captureFile(key, record.relPath, local, reason);
    const held: PublicationRecord = {
      ...record,
      phase: 'held',
      holdReason: reason,
      localBytes: local,
    };
    await this.#custody.writePublication(key, held);
    const paths = this.#paths(held);
    let retained = await this.#readAndCapture(key, held, paths.capture, reason);
    let current = await this.#readAndCapture(key, held, paths.target, reason);
    const restorable =
      !held.publicationSucceeded &&
      retained !== null &&
      equalPublicationBytes(retained.bytes, local);
    if (restorable && current === null) {
      try {
        await this.#publish(paths.capture, paths.target, held, permit);
      } catch (error) {
        if ((await this.#readAndCapture(key, held, paths.target, reason)) === null) throw error;
      }
      await this.#normalizeOwnedLinks(key, held, permit);
      retained = await this.#readAndCapture(key, held, paths.capture, reason);
      current = await this.#readAndCapture(key, held, paths.target, reason);
    } else if (
      restore === 'put-back' &&
      restorable &&
      current !== null &&
      this.#isPublished(current, held)
    ) {
      await this.#putBack(key, held, permit);
      retained = await this.#readAndCapture(key, held, paths.capture, reason);
      current = await this.#readAndCapture(key, held, paths.target, reason);
    }
    return {
      kind: 'held',
      publicationId: held.id,
      seq: held.seq,
      relPath: held.relPath,
      reason,
      base: held.accountedBytes,
      local,
      incoming: held.incomingBytes,
      retainedPath: retained === null ? null : paths.capture,
      publishedFile: current !== null && this.#isPublished(current, held) ? current : null,
    };
  }

  async #readAndCapture(
    key: DocKey,
    record: PublicationRecord,
    path: string,
    reason: string,
  ): Promise<PublishedFile | null> {
    const file = await this.#readSettled(record, path);
    if (file !== null) await this.#custody.captureFile(key, record.relPath, file.bytes, reason);
    return file;
  }

  #checkAdmission(record: PublicationRecord): void {
    try {
      this.#assertAdmitted?.(record.relPath);
      if (record.sourceRemoval !== null) this.#assertAdmitted?.(record.sourceRemoval.relPath);
    } catch (error) {
      throw new PublicationAdmissionRefused(error);
    }
  }

  #read(record: PublicationRecord, path: string): Promise<PublishedFile | null> {
    this.#checkAdmission(record);
    return readPublicationFile(path, () => this.#checkAdmission(record));
  }

  async #runAdmitted<T>(
    key: DocKey,
    record: PublicationRecord,
    operation: () => Promise<T>,
    permit?: SafetyPermit,
  ): Promise<T> {
    try {
      this.#checkAdmission(record);
      return await operation();
    } catch (error) {
      if (!(error instanceof PublicationAdmissionRefused)) throw error;
      const retained = await this.#custody.readPublication(key);
      if (retained !== null && retained.id === record.id && !retained.publicationSucceeded) {
        const paths = this.#paths(retained);
        await this.#unparkStaged(retained, permit, 'unchecked');
        await this.#normalizeOwnedLinks(key, retained, permit, 'unchecked');
        if ((await this.#exists(paths.capture)) && !(await this.#exists(paths.target))) {
          try {
            await this.#publish(paths.capture, paths.target, undefined, permit);
          } catch (restoreError) {
            if (!(await this.#exists(paths.target))) throw restoreError;
          }
        } else if (await this.#exists(paths.capture)) {
          const current = await readPublicationFile(paths.target);
          if (current !== null && this.#isPublished(current, retained))
            await this.#putBack(key, retained, permit, 'unchecked');
        }
      }
      throw error.refusal;
    }
  }

  async #exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw error;
    }
  }

  #isPublished(file: PublishedFile, record: PublicationRecord): boolean {
    return (
      file.fileIdentity === record.stagedIdentity &&
      equalPublicationBytes(file.bytes, record.incomingBytes)
    );
  }

  #target(relPath: string): string {
    return resolveWriteTargetWithinFolder(relPath, this.#boundFolder, this.#hostNames);
  }

  #paths(record: PublicationRecord): ArtifactPaths & { target: string } {
    return { target: this.#target(record.relPath), ...this.#artifactPaths(record) };
  }

  #artifactPaths(record: PublicationRecord): ArtifactPaths {
    return {
      draft: this.#artifactPath(record, 'draft'),
      stage: this.#artifactPath(record, 'stage'),
      capture: this.#artifactPath(record, 'capture'),
    };
  }

  #artifactPath(record: PublicationRecord, source: 'draft' | 'stage' | 'capture'): string {
    try {
      return this.#target(publicationArtifactPath(record.relPath, record, source));
    } catch (error) {
      if (record.shortArtifactNames === true || !isErrno(error, 'ENAMETOOLONG')) throw error;
      return this.#target(
        publicationArtifactPath(record.relPath, { ...record, shortArtifactNames: true }, source),
      );
    }
  }

  async #publish(
    from: string,
    to: string,
    record?: PublicationRecord,
    permit?: SafetyPermit,
  ): Promise<void> {
    if (record !== undefined) this.#checkAdmission(record);
    await crossWith(permit, () => {
      if (this.#fs.publish) return this.#fs.publish(from, to);
      publishFile(from, to, false);
    });
  }

  async #sync(path: string): Promise<void> {
    if (this.#fs.sync) await this.#fs.sync(path);
    else syncFileAndParents(path);
  }

  async #normalizeOwnedLinks(
    key: DocKey,
    record: PublicationRecord,
    permit: SafetyPermit | undefined,
    admission: 'checked' | 'unchecked' = 'checked',
  ): Promise<void> {
    const paths = this.#paths(record);
    for (const source of ['stage', 'capture'] as const) {
      const identity = source === 'stage' ? record.stagedIdentity : record.displacedIdentity;
      if (identity === null) continue;
      let privateFile: BigIntStats;
      let destination: BigIntStats;
      try {
        privateFile = await lstat(paths[source], { bigint: true });
        destination = await lstat(paths.target, { bigint: true });
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      if (
        !privateFile.isFile() ||
        !destination.isFile() ||
        privateFile.nlink !== 2n ||
        destination.nlink !== 2n ||
        `${privateFile.dev}:${privateFile.ino}` !== identity ||
        `${destination.dev}:${destination.ino}` !== identity
      )
        continue;
      if ((await this.#custody.readPublication(key))?.id !== record.id)
        throw new Error('Publication ownership changed before link normalization');
      if (admission === 'checked') this.#checkAdmission(record);
      await crossWith(permit, () =>
        (this.#fs.unlink ?? nodeUnlink)(paths[source], this.#owned(record, source, identity)),
      );
      await this.#sync(paths.target);
    }
  }

  async #removeOwned(
    key: DocKey,
    record: PublicationRecord,
    candidateObservation: PublishedFile | null = null,
    permit?: SafetyPermit,
  ): Promise<void> {
    const paths = this.#paths(record);
    await this.#removeArtifacts(key, record, paths, permit);
    const current = await this.#readSettled(record, paths.target);
    if (current === null) return;
    if (!equalPublishedFiles(current, candidateObservation))
      await this.#custody.captureFile(key, record.relPath, current.bytes, 'publication-retirement');
    await this.#sync(paths.target);
  }

  async #removeArtifacts(
    key: DocKey,
    record: PublicationRecord,
    paths: ArtifactPaths,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    const parked = await this.#readSettled(record, paths.stage);
    if (parked !== null && !equalPublicationBytes(parked.bytes, record.incomingBytes))
      await this.#custody.captureFile(key, record.relPath, parked.bytes, 'publication-retirement');
    for (const path of [paths.draft, paths.capture, paths.stage])
      await crossWith(permit, () => this.#unlinkIfPresent(path, record));
  }

  async #readSettled(record: PublicationRecord, path: string): Promise<PublishedFile | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#read(record, path);
      } catch (error) {
        if (
          !(error instanceof PublicationFileError) ||
          error.kind !== 'changed-during-read' ||
          attempt >= SETTLED_READ_ATTEMPTS
        )
          throw error;
      }
    }
  }

  async #unlinkIfPresent(path: string, record: PublicationRecord): Promise<void> {
    this.#checkAdmission(record);
    try {
      await (this.#fs.unlink ?? nodeUnlink)(path);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  async #clear(key: DocKey, publicationId: string): Promise<void> {
    const current = await this.#custody.readPublication(key);
    if (current === null || current.id !== publicationId)
      throw new Error('Publication ownership changed before completion');
    if (current.sourceRemoval?.completed === false)
      throw new Error('Publication source removal is incomplete');
    this.#checkAdmission(current);
    if (!(await this.#custody.clearPublication(key, publicationId)))
      throw new Error('Publication ownership changed before completion');
  }
}
