import type { Connection, Document, Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AgentSessionManager } from './agent-sessions.ts';
import { forceUnloadCurrentDocument } from './forced-unload.ts';
import { getLogger } from './runtime-logger.ts';
import type { DocLifetime } from './storage/providers.ts';

export type ResidentRetirementCause = 'veto' | 'superseded' | 'deferred';

export type ResidentRetirementRemoval = 'renamed' | 'deleted-upstream';

export interface RenameTarget {
  readonly from: DocumentPath;
  readonly to: DocumentPath;
}

export function renamedDestinationNames(renamed: readonly RenameTarget[]): readonly DocumentPath[] {
  return [...new Set(renamed.filter(({ from, to }) => from !== to).map(({ to }) => to))];
}

export interface ResidentRetirementBlock {
  readonly name: string;
  readonly docId: string | undefined;
  readonly epoch: string | undefined;
  readonly removal: ResidentRetirementRemoval | undefined;
  readonly reason: ResidentRetirementCause;
  readonly attempts: number;
  readonly faults: number;
  readonly failed: boolean;
}

export const RESIDENT_RETIREMENT_FAULT_LIMIT = 3;

const RESIDENT_RETIREMENT_RETRY_BASE_MS = 1_000;

export const RESIDENT_RETIREMENT_RETRY_CAP_MS = 5 * 60_000;

export function residentRetirementRetryDelayMs(faults: number): number {
  return Math.min(
    RESIDENT_RETIREMENT_RETRY_BASE_MS * 2 ** Math.max(0, faults - 1),
    RESIDENT_RETIREMENT_RETRY_CAP_MS,
  );
}

const RETRY_CAP_MINUTES = RESIDENT_RETIREMENT_RETRY_CAP_MS / 60_000;

const FAILED_RESIDENT_RETIREMENT_RELEASE = `retried every ${RETRY_CAP_MINUTES} minutes with each fault logged by resident-retirement; restarting the server always releases it, and it may release sooner once every editor and agent connection to the document closes`;

export function describeResidentRetirementBlocks(
  blocked: readonly Pick<ResidentRetirementBlock, 'name' | 'failed'>[],
): string {
  const failed = blocked.filter((block) => block.failed).map(({ name }) => name);
  const pending = blocked.filter((block) => !block.failed).map(({ name }) => name);
  const parts: string[] = [];
  if (pending.length > 0)
    parts.push(
      `documents whose retirement is pending (retried by the next file sync pass): ${pending.join(', ')}`,
    );
  if (failed.length > 0)
    parts.push(
      `documents whose retirement failed (${FAILED_RESIDENT_RETIREMENT_RELEASE}): ${failed.join(', ')}`,
    );
  return parts.join('; ');
}

export interface ResidentRetirementReport {
  readonly retired: readonly string[];
  readonly blocked: readonly ResidentRetirementBlock[];
}

export type ResidentRetirementHost = Pick<
  Hocuspocus,
  'documents' | 'shouldUnloadDocument' | 'unloadDocument'
>;

export type ResidentRetirementSessions = Pick<AgentSessionManager, 'closeForDocument'>;

export class ResidentRetirementError extends AggregateError {
  readonly blocked: readonly ResidentRetirementBlock[];
  readonly faults: readonly unknown[];

  constructor(
    blocked: readonly ResidentRetirementBlock[],
    faults: readonly unknown[],
    message: string,
  ) {
    super(faults, message);
    this.name = 'ResidentRetirementError';
    this.blocked = blocked;
    this.faults = faults;
  }
}

export function isRecognizedResidentRetirement(error: unknown): error is ResidentRetirementError {
  return (
    error instanceof ResidentRetirementError &&
    error.faults.length === 0 &&
    error.blocked.length > 0 &&
    error.blocked.every(isWellFormedBlock)
  );
}

function isWellFormedBlock(block: ResidentRetirementBlock): boolean {
  const validLineage =
    block.docId === undefined && block.epoch === undefined
      ? true
      : typeof block.docId === 'string' &&
        block.docId.length > 0 &&
        typeof block.epoch === 'string' &&
        block.epoch.length > 0;
  return (
    typeof block.name === 'string' &&
    block.name.length > 0 &&
    validLineage &&
    (block.removal === undefined ||
      block.removal === 'renamed' ||
      block.removal === 'deleted-upstream') &&
    (block.reason === 'veto' || block.reason === 'superseded' || block.reason === 'deferred') &&
    Number.isSafeInteger(block.attempts) &&
    block.attempts >= 0 &&
    Number.isSafeInteger(block.faults) &&
    block.faults >= 0 &&
    typeof block.failed === 'boolean'
  );
}

class DetachedResidentError extends Error {
  constructor(name: string) {
    super(`Retired document ${name} is no longer mapped but is still loaded or held`);
    this.name = 'DetachedResidentError';
  }
}

interface ResidentRetirementRecord {
  readonly document: Document;
  readonly name: string;
  readonly docId: DocLifetime['docId'] | undefined;
  readonly epoch: string | undefined;
  readonly removal: ResidentRetirementRemoval | undefined;
  readonly cause: ResidentRetirementCause;
  attempts: number;
  faults: number;
  failed: boolean;
  retryAt: number;
}

function lineageLogFields(
  docId: string | undefined,
  epoch?: string | undefined,
): { readonly docId?: string; readonly epoch?: string } {
  return {
    ...(docId === undefined ? {} : { docId }),
    ...(epoch === undefined ? {} : { epoch }),
  };
}

function faultOf(name: string, faults: readonly unknown[]): unknown {
  return faults.length === 1
    ? faults[0]
    : new AggregateError(faults, `Retiring document ${name} faulted`);
}

const RESET_CONNECTION: NonNullable<Parameters<Connection['close']>[0]> = {
  code: 4205,
  reason: 'Reset Connection',
};

const unloadCauses = new WeakMap<Document, ResidentRetirementCause>();

export function recordResidentUnloadCause(
  document: Document,
  cause: ResidentRetirementCause,
): void {
  unloadCauses.set(document, cause);
}

export function residentUnloadCause(document: Document): ResidentRetirementCause {
  return unloadCauses.get(document) ?? 'veto';
}

export interface ResidentRetirementOwner {
  record(input: {
    readonly document: Document;
    readonly name: string;
    readonly lifetime: DocLifetime | undefined;
    readonly removal: ResidentRetirementRemoval | undefined;
    readonly cause: ResidentRetirementCause;
  }): void;
  report(): ResidentRetirementReport;
  drain(names?: ReadonlySet<string>): Promise<ResidentRetirementReport>;
}

export function createResidentRetirementOwner(options: {
  readonly host: ResidentRetirementHost;
  readonly sessions: ResidentRetirementSessions;
  readonly now?: () => number;
}): ResidentRetirementOwner {
  const { host, sessions } = options;
  const now = options.now ?? Date.now;
  const log = getLogger('resident-retirement');
  const records = new Map<Document, ResidentRetirementRecord>();

  const blockOf = (record: ResidentRetirementRecord): ResidentRetirementBlock => ({
    name: record.name,
    docId: record.docId,
    epoch: record.epoch,
    removal: record.removal,
    reason: record.cause,
    attempts: record.attempts,
    faults: record.faults,
    failed: record.failed,
  });

  const mapped = (record: ResidentRetirementRecord): boolean =>
    host.documents.get(record.name) === record.document;

  const settled = (record: ResidentRetirementRecord): boolean =>
    !mapped(record) && record.document.isDestroyed && record.document.getConnectionsCount() === 0;

  async function attempt(record: ResidentRetirementRecord): Promise<'retired' | 'blocked'> {
    const { document, name } = record;
    const faults: unknown[] = [];
    try {
      await sessions.closeForDocument(document);
    } catch (error) {
      faults.push(error);
    }
    for (const connection of document.getConnections()) {
      try {
        connection.close(RESET_CONNECTION);
      } catch (error) {
        faults.push(error);
      }
    }
    if (mapped(record)) {
      try {
        await forceUnloadCurrentDocument(host, document);
      } catch (error) {
        faults.push(error);
      }
    }
    if (settled(record)) {
      if (faults.length > 0) {
        record.attempts += 1;
        const { docId, epoch, attempts } = record;
        log.warn(
          {
            err: faultOf(name, faults),
            name,
            ...lineageLogFields(docId, epoch),
            attempts,
            stepFaults: faults.length,
          },
          'A resident retirement faulted during its close sequence; the page settled and retired',
        );
      }
      return 'retired';
    }
    if (faults.length > 0) throw faultOf(name, faults);
    if (mapped(record)) {
      record.attempts += 1;
      return 'blocked';
    }
    throw new DetachedResidentError(name);
  }

  async function settle(record: ResidentRetirementRecord): Promise<'retired' | 'blocked'> {
    if (now() < record.retryAt) return settled(record) ? 'retired' : 'blocked';
    try {
      const outcome = await attempt(record);
      if (outcome === 'blocked') {
        if (record.failed)
          log.info(
            { name: record.name, ...lineageLogFields(record.docId, record.epoch) },
            'A failed resident retirement ran its close sequence without a fault and is pending again',
          );
        record.faults = 0;
        record.failed = false;
        record.retryAt = 0;
      }
      return outcome;
    } catch (error) {
      record.attempts += 1;
      record.faults += 1;
      record.failed = record.faults >= RESIDENT_RETIREMENT_FAULT_LIMIT;
      const retryInMs = record.failed
        ? RESIDENT_RETIREMENT_RETRY_CAP_MS
        : residentRetirementRetryDelayMs(record.faults);
      record.retryAt = now() + retryInMs;
      const { name, docId, epoch, attempts, faults } = record;
      log.warn(
        { err: error, name, ...lineageLogFields(docId, epoch), attempts, faults, retryInMs },
        'A resident retirement faulted; its page stays held and the owner retries it once retryInMs elapses',
      );
      if (faults === RESIDENT_RETIREMENT_FAULT_LIMIT) {
        log.error(
          { name, ...lineageLogFields(docId, epoch), attempts, faults },
          `A resident retirement failed; its page stays held, ${FAILED_RESIDENT_RETIREMENT_RELEASE}`,
        );
      }
      return 'blocked';
    }
  }

  return {
    record: (input) => {
      const present = records.get(input.document);
      if (present !== undefined) return;
      const docId = input.lifetime?.docId;
      const epoch = input.lifetime?.epoch;
      records.set(input.document, {
        document: input.document,
        name: input.name,
        docId,
        epoch,
        removal: input.removal,
        cause: input.cause,
        attempts: 0,
        faults: 0,
        failed: false,
        retryAt: 0,
      });
      log.info(
        { name: input.name, ...lineageLogFields(docId), cause: input.cause },
        'A resident retirement is pending; the next file sync pass retries it',
      );
    },
    report: () => ({ retired: [], blocked: [...records.values()].map(blockOf) }),
    drain: async (names) => {
      const retired: string[] = [];
      for (const [document, record] of records) {
        if (names !== undefined && !names.has(record.name)) continue;
        if ((await settle(record)) === 'retired') {
          records.delete(document);
          unloadCauses.delete(document);
          retired.push(record.name);
        }
      }
      const blocked = [...records.values()].map(blockOf);
      for (const name of retired) log.info({ name }, 'A pending resident retirement completed');
      const pending = blocked.filter((block) => !block.failed);
      const failed = blocked.filter((block) => block.failed);
      if (pending.length > 0)
        log.warn(
          { blocked: pending.slice(0, 20), count: pending.length },
          'Resident retirements are still pending; the owner retries each one on a later file sync pass',
        );
      if (failed.length > 0)
        log.warn(
          { blocked: failed.slice(0, 20), count: failed.length },
          `Resident retirements failed and their pages stay held; each is ${FAILED_RESIDENT_RETIREMENT_RELEASE}`,
        );
      return { retired, blocked };
    },
  };
}
