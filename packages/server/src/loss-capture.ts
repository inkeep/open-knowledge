import { join } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core/brain-discovery';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import { getLogger } from './runtime-logger.ts';
import { RotatingAppender } from './telemetry-file-sink.ts';

const log = getLogger('loss-capture');

export * from './loss-capture-model.ts';

import {
  LOSS_CAPTURE_SCHEMA_VERSION,
  type LossCaptureEvent,
  type LossCaptureEventInput,
  LossCaptureEventSchema,
} from './loss-capture-model.ts';

const LOSS_CAPTURE_MAX_BYTES = 12_582_912;

export function lossCaptureCurrentPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.lossCurrent);
}

export function lossCapturePreviousPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.lossPrevious);
}

export interface LossCaptureRingOpts {
  projectDir: string;
  home?: string;
  maxBytes?: number;
  now?: () => number;
  recordingEnabled?: () => boolean;
}

const STORED_PATH = 'docName';

export function parseLossCaptureLines(raw: string): LossCaptureEvent[] {
  const out: LossCaptureEvent[] = [];
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof json !== 'object' || json === null || !(STORED_PATH in json)) continue;
    const parsed = LossCaptureEventSchema.safeParse({ ...json, documentPath: json[STORED_PATH] });
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export class LossCaptureRing {
  #appender?: RotatingAppender;
  readonly #options: LossCaptureRingOpts;
  readonly #now: () => number;
  readonly #recordingEnabled?: () => boolean;
  readonly #seqByDoc = new Map<string, number>();

  constructor(opts: LossCaptureRingOpts) {
    this.#options = opts;
    this.#recordingEnabled = opts.recordingEnabled;
    this.#now = opts.now ?? Date.now;
  }

  record(input: LossCaptureEventInput): Promise<void> {
    if (this.#recordingEnabled?.() === false) return Promise.resolve();
    this.#appender ??= new RotatingAppender({
      currentPath: lossCaptureCurrentPath(this.#options.projectDir, this.#options.home),
      previousPath: lossCapturePreviousPath(this.#options.projectDir, this.#options.home),
      maxBytes: this.#options.maxBytes ?? LOSS_CAPTURE_MAX_BYTES,
    });
    const seq = (this.#seqByDoc.get(input.documentPath) ?? 0) + 1;
    this.#seqByDoc.set(input.documentPath, seq);
    const event: LossCaptureEvent = {
      ts: this.#now(),
      schemaVersion: LOSS_CAPTURE_SCHEMA_VERSION,
      seq,
      event: input.event,
      documentPath: input.documentPath,
      writerId: input.writerId,
      ...(input.site !== undefined ? { site: input.site } : {}),
      ...(input.direction !== undefined ? { direction: input.direction } : {}),
      ...(input.lostLen !== undefined ? { lostLen: input.lostLen } : {}),
      ...(input.candidateBytes !== undefined ? { candidateBytes: input.candidateBytes } : {}),
      ...(input.digest !== undefined ? { digest: input.digest } : {}),
      ...(input.which !== undefined ? { which: input.which } : {}),
      ...(input.witnessAvailable !== undefined ? { witnessAvailable: input.witnessAvailable } : {}),
      ...(input.connections !== undefined ? { connections: input.connections } : {}),
    };
    const { documentPath, ...rest } = event;
    return this.#appender
      .append(`${JSON.stringify({ ...rest, [STORED_PATH]: documentPath })}\n`)
      .catch((err: unknown) => {
        log.warn({ event: input.event, err }, '[loss-capture] failed to write loss-class event');
      });
  }

  drain(): Promise<void> {
    if (this.#appender) return this.#appender.drain();
    return RotatingAppender.drainPath(
      lossCaptureCurrentPath(this.#options.projectDir, this.#options.home),
    );
  }
}
