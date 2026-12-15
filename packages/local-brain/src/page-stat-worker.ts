import type { BigIntStats } from 'node:fs';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getLogger } from '@inkeep/openknowledge-server';

const log = getLogger('page-stat-worker');

export interface PageStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
  readonly regularFile: boolean;
}

export type PageStatResult = PageStat | NodeJS.ErrnoException;

interface StatReply {
  readonly fields: BigInt64Array;
  readonly failures: readonly (readonly [index: number, code: string, message: string])[];
}

interface InFlight {
  readonly count: number;
  readonly folder: string;
  readonly sentAt: number;
  readonly settle: (results: PageStatResult[] | undefined) => void;
}

const FIELDS = 7;

const IDLE_REAP_MS = 60_000;

const RESPAWN_AFTER_FAILURE_MS = 60_000;

const SLOW_REQUEST_MS = 10_000;

const STAT_WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { constants, lstatSync } = require('node:fs');
const fileType = BigInt(constants.S_IFMT);
const regularFile = BigInt(constants.S_IFREG);
parentPort.on('message', (paths) => {
  const fields = new BigInt64Array(paths.length * ${FIELDS});
  const failures = [];
  for (let index = 0; index < paths.length; index++) {
    try {
      const stat = lstatSync(paths[index], { bigint: true });
      const at = index * ${FIELDS};
      fields[at] = stat.dev;
      fields[at + 1] = stat.ino;
      fields[at + 2] = stat.size;
      fields[at + 3] = stat.mtimeNs;
      fields[at + 4] = stat.ctimeNs;
      fields[at + 5] = stat.nlink;
      fields[at + 6] = (stat.mode & fileType) === regularFile ? 1n : 0n;
    } catch (error) {
      failures.push([index, String(error?.code ?? 'EUNKNOWN'), String(error?.message ?? error)]);
    }
  }
  parentPort.postMessage({ fields, failures }, [fields.buffer]);
});
`;

export function pageStatOf(stat: BigIntStats): PageStat {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    nlink: stat.nlink,
    regularFile: stat.isFile(),
  };
}

class PageStatWorker {
  readonly #worker: Worker;
  readonly #gone: (failed: boolean) => void;
  #inFlight: InFlight | undefined;
  #handedBack = 0;
  #reap: NodeJS.Timeout | undefined;
  #slow: NodeJS.Timeout | undefined;

  constructor(gone: (failed: boolean) => void) {
    this.#gone = gone;
    this.#worker = new Worker(STAT_WORKER_SOURCE, { eval: true });
    this.#worker.unref();
    this.#worker.on('message', (reply: StatReply) => this.#settle(reply));
    this.#worker.on('error', (error) => this.#fail(error));
    this.#worker.on('exit', (code) => this.#fail(new Error(`Page stat worker exited (${code})`)));
  }

  handBack(): boolean {
    if (this.#inFlight === undefined) return false;
    this.#handedBack++;
    return true;
  }

  lstat(paths: readonly string[]): Promise<PageStatResult[] | undefined> {
    return new Promise((settle) => {
      clearTimeout(this.#reap);
      const folder = dirname(paths[0] ?? '');
      this.#inFlight = { count: paths.length, folder, sentAt: Date.now(), settle };
      this.#handedBack = 0;
      this.#slow = setTimeout(() => {
        log.warn(
          { folder, pages: paths.length, waitedMs: SLOW_REQUEST_MS },
          'A page stat request has waited 10 s, so its volume may be stalled; other folders are checked page by page until it returns',
        );
      }, SLOW_REQUEST_MS);
      this.#slow.unref();
      this.#worker.ref();
      this.#worker.postMessage(paths);
    });
  }

  #settle({ fields, failures }: StatReply): void {
    const inFlight = this.#inFlight;
    if (!inFlight) return;
    this.#inFlight = undefined;
    clearTimeout(this.#slow);
    const waitedMs = Date.now() - inFlight.sentAt;
    if (waitedMs >= SLOW_REQUEST_MS)
      log.info(
        { folder: inFlight.folder, waitedMs, handedBack: this.#handedBack },
        'A slow page stat request returned',
      );
    this.#worker.unref();
    this.#reap = setTimeout(() => {
      this.#gone(false);
      void this.#worker.terminate();
    }, IDLE_REAP_MS);
    this.#reap.unref();
    const results: PageStatResult[] = [];
    for (let index = 0; index < inFlight.count; index++) {
      const at = index * FIELDS;
      results.push({
        dev: fields[at],
        ino: fields[at + 1],
        size: fields[at + 2],
        mtimeNs: fields[at + 3],
        ctimeNs: fields[at + 4],
        nlink: fields[at + 5],
        regularFile: fields[at + 6] === 1n,
      });
    }
    for (const [index, code, message] of failures)
      results[index] = Object.assign(new Error(message), { code });
    inFlight.settle(results);
  }

  #fail(error: Error): void {
    clearTimeout(this.#reap);
    clearTimeout(this.#slow);
    const inFlight = this.#inFlight;
    this.#inFlight = undefined;
    if (inFlight)
      log.warn(
        { err: error },
        'Page stat worker failed, so each page is checked with its own lstat',
      );
    this.#gone(inFlight !== undefined);
    inFlight?.settle(undefined);
  }
}

let shared: PageStatWorker | undefined;
let unavailableUntil = 0;

export function lstatPages(paths: readonly string[]): Promise<PageStatResult[] | undefined> {
  if (shared?.handBack() || Date.now() < unavailableUntil) return Promise.resolve(undefined);
  try {
    const worker =
      shared ??
      new PageStatWorker((failed) => {
        if (shared === worker) shared = undefined;
        if (failed) unavailableUntil = Date.now() + RESPAWN_AFTER_FAILURE_MS;
      });
    shared = worker;
    return worker.lstat(paths);
  } catch (error) {
    log.warn(
      { err: error },
      'Page stat worker could not start, so each page is checked with its own lstat',
    );
    unavailableUntil = Date.now() + RESPAWN_AFTER_FAILURE_MS;
    return Promise.resolve(undefined);
  }
}
