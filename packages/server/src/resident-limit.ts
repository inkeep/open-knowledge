import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';

export const RESIDENT_LIMIT_REJECTION_REASON = COLLABORATION_REJECTION.residentLimit;

export class ResidentLimitError extends Error {
  readonly reason: string = RESIDENT_LIMIT_REJECTION_REASON;

  constructor() {
    super('The resident-document limit has been reached.');
    this.name = 'ResidentLimitError';
  }
}

export class ResidentPageSizeLimitError extends Error {
  readonly reason:
    | typeof COLLABORATION_REJECTION.documentOpenTooLarge
    | typeof RESIDENT_LIMIT_REJECTION_REASON;
  readonly limit = DOCUMENT_OPEN_BYTE_LIMIT;
  readonly documentPath: string;
  readonly size: number;

  constructor(documentPath: string, size: number, understandsPageOpenLimit = false) {
    super();
    this.reason = understandsPageOpenLimit
      ? COLLABORATION_REJECTION.documentOpenTooLarge
      : RESIDENT_LIMIT_REJECTION_REASON;
    this.documentPath = documentPath;
    this.size = size;
    this.name = 'ResidentPageSizeLimitError';
    this.message = `Document "${documentPath}" is ${size} bytes; the page-open limit is ${this.limit} bytes.`;
  }
}

export class QuarantinedPageOpenError extends ResidentPageSizeLimitError {
  constructor(documentPath: string) {
    super(documentPath, 0, true);
    this.name = 'QuarantinedPageOpenError';
    this.message = `Document "${documentPath}" is refused because loading it crashed the brain's server twice.`;
  }
}

export interface ResidentBudget {
  readonly bytes: number;
  readonly unloadedBytes: number;
  sizeOf(name: string): number | undefined;
  loadingSizeOf(name: string): number | undefined;
  grownSizeOf(name: string, sourceBytes: number): number | undefined;
}

export type ResidentSnapshot = {
  readonly reason: 'none' | 'count' | 'heap-bytes';
  readonly documents: number;
  readonly document_limit: number;
  readonly reservations: number;
  readonly heap_evaluated: boolean;
  readonly heap_bytes?: number;
  readonly heap_limit?: number;
  readonly estimated_documents?: number;
  readonly estimated_bytes?: number;
};

interface Candidate {
  readonly name: string;
  readonly loadingBytes: number | undefined;
}

export class ResidentSlots {
  private readonly limit: number;
  private readonly resident: () => Iterable<string>;
  private readonly budget: ResidentBudget | undefined;
  private readonly reservations = new Map<string, { count: number; bytes: number | undefined }>();

  constructor(limit: number, resident: () => Iterable<string>, budget?: ResidentBudget) {
    this.limit = limit;
    this.resident = resident;
    this.budget = budget;
  }

  private loadingCharge(budget: ResidentBudget, name: string, candidate?: Candidate): number {
    if (candidate?.name === name && candidate.loadingBytes !== undefined)
      return candidate.loadingBytes;
    return this.reservations.get(name)?.bytes ?? budget.loadingSizeOf(name) ?? budget.unloadedBytes;
  }

  private assess(
    names: ReadonlySet<string>,
    replacement?: { readonly name: string; readonly bytes: number },
    reserved = false,
    candidate?: Candidate,
  ): ResidentSnapshot {
    const state = {
      documents: names.size,
      document_limit: this.limit,
      reservations: this.reservations.size,
      heap_evaluated: false,
    };
    if (names.size > this.limit) return { ...state, reason: 'count' };
    const budget = this.budget;
    if (!budget || names.size < 2 || reserved) return { ...state, reason: 'none' };
    let bytes = 0;
    let estimated = 0;
    let estimatedBytes = 0;
    for (const name of names) {
      const size = replacement?.name === name ? replacement.bytes : budget.sizeOf(name);
      if (size !== undefined) {
        bytes += size;
        continue;
      }
      const charge = this.loadingCharge(budget, name, candidate);
      estimated++;
      estimatedBytes += charge;
      bytes += charge;
    }
    return {
      ...state,
      reason: bytes > budget.bytes ? 'heap-bytes' : 'none',
      heap_evaluated: true,
      heap_bytes: bytes,
      heap_limit: budget.bytes,
      estimated_documents: estimated,
      estimated_bytes: estimatedBytes,
    };
  }

  snapshot(name?: string, reservation = false, loadingBytes?: number): ResidentSnapshot {
    const names = this.occupiedNames();
    const reserved = reservation && name !== undefined && names.has(name);
    if (name !== undefined) names.add(name);
    return this.assess(
      names,
      undefined,
      reserved,
      name === undefined ? undefined : { name, loadingBytes },
    );
  }

  growthFits(name: string, before: number, after: number): boolean {
    if (after <= before) return true;
    const names = this.occupiedNames();
    names.add(name);
    const grown = this.budget?.grownSizeOf(name, after);
    return (
      this.assess(names, grown === undefined ? undefined : { name, bytes: grown }).reason === 'none'
    );
  }

  loadWouldExceed(name: string): boolean {
    return this.snapshot(name).reason !== 'none';
  }

  wouldExceed(name: string, loadingBytes?: number): boolean {
    return this.snapshot(name, true, loadingBytes).reason !== 'none';
  }

  private occupiedNames(): Set<string> {
    const names = new Set(this.resident());
    for (const name of this.reservations.keys()) names.add(name);
    return names;
  }

  get occupied(): number {
    return this.occupiedNames().size;
  }

  isReserved(name: string): boolean {
    return this.reservations.has(name);
  }

  reserve(name: string, loadingBytes?: number): (() => void) | undefined {
    if (this.wouldExceed(name, loadingBytes)) return undefined;
    const held = this.reservations.get(name);
    const bytes =
      held?.bytes === undefined || loadingBytes === undefined
        ? (held?.bytes ?? loadingBytes)
        : Math.max(held.bytes, loadingBytes);
    this.reservations.set(name, { count: (held?.count ?? 0) + 1, bytes });
    return () => {
      const current = this.reservations.get(name);
      if (current === undefined) return;
      if (current.count > 1) this.reservations.set(name, { ...current, count: current.count - 1 });
      else this.reservations.delete(name);
    };
  }
}
