import { parseByteRangeHeader, RANGE_MALFORMED, RANGE_UNSATISFIABLE } from './parse-byte-range.ts';
import { assetContentTypeForPath } from './services/asset-classification.ts';
import type { AssetByteRange } from './storage/providers.ts';

export type RangeDecision =
  | { readonly kind: 'satisfiable'; readonly range: AssetByteRange }
  | { readonly kind: 'unsatisfiable' }
  | { readonly kind: 'ignore' };

export interface RangeRequestInput {
  readonly rangeHeader: string | undefined;
  readonly ifRangeHeader: string | undefined;
  readonly byteLength: number;
}

export function decideRangeRequest(input: RangeRequestInput): RangeDecision {
  const header = input.rangeHeader;
  if (header === undefined || input.ifRangeHeader !== undefined) return { kind: 'ignore' };
  const unitEnd = header.indexOf('=');
  if (unitEnd === -1 || header.slice(0, unitEnd).toLowerCase() !== 'bytes') {
    return { kind: 'ignore' };
  }
  const parsed = parseByteRangeHeader(input.byteLength, header);
  if (parsed === RANGE_UNSATISFIABLE) return { kind: 'unsatisfiable' };
  if (parsed === RANGE_MALFORMED) return { kind: 'ignore' };
  if (parsed.length !== 1) return { kind: 'ignore' };
  const only = parsed[0];
  if (only === undefined) return { kind: 'ignore' };
  return { kind: 'satisfiable', range: { start: only.start, end: only.end } };
}

export type AssetServeHeaders = Readonly<Record<string, string>>;

export interface AssetServePlanInput {
  readonly method: string | undefined;
  readonly requested: RangeDecision;
  readonly byteLength: number;
  readonly mtimeMs?: number;
  readonly path: string;
  readonly callerHeaders?: AssetServeHeaders;
}

export type AssetServePlan =
  | {
      readonly kind: 'full';
      readonly status: 200;
      readonly headers: AssetServeHeaders;
      readonly sendBody: boolean;
    }
  | {
      readonly kind: 'partial';
      readonly status: 206;
      readonly headers: AssetServeHeaders;
      readonly range: AssetByteRange;
      readonly sendBody: boolean;
    }
  | { readonly kind: 'unsatisfiable'; readonly status: 416; readonly headers: AssetServeHeaders };

function contentTypeForPath(path: string): string {
  const mime = assetContentTypeForPath(path);
  if (mime === null) return 'application/octet-stream';
  return mime === 'text/html' ? 'text/html;charset=utf-8' : mime;
}

function againstDeliveredSize(
  range: AssetByteRange,
  byteLength: number,
): AssetByteRange | 'unsatisfiable' {
  if (range.start >= byteLength) return 'unsatisfiable';
  return range.end < byteLength ? range : { start: range.start, end: byteLength - 1 };
}

class HeaderRecord {
  private readonly entries = new Map<string, readonly [name: string, value: string]>();

  constructor(initial: AssetServeHeaders | undefined) {
    if (initial === undefined) return;
    for (const [name, value] of Object.entries(initial)) this.set(name, value);
  }

  set(name: string, value: string): void {
    this.entries.set(name.toLowerCase(), [name, value]);
  }

  setIfAbsent(name: string, value: string): void {
    if (!this.entries.has(name.toLowerCase())) this.set(name, value);
  }

  toRecord(): AssetServeHeaders {
    return Object.fromEntries(this.entries.values());
  }
}

export function planAssetServe(input: AssetServePlanInput): AssetServePlan {
  const { requested, byteLength } = input;
  const headers = new HeaderRecord(input.callerHeaders);

  const reconciled =
    requested.kind === 'satisfiable'
      ? againstDeliveredSize(requested.range, byteLength)
      : requested.kind;
  if (reconciled === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${byteLength}`);
    return { kind: 'unsatisfiable', status: 416, headers: headers.toRecord() };
  }

  const range = reconciled === 'ignore' ? undefined : reconciled;
  headers.setIfAbsent('Content-Type', contentTypeForPath(input.path));
  if (input.mtimeMs !== undefined) {
    headers.setIfAbsent('Last-Modified', new Date(input.mtimeMs).toUTCString());
  }
  headers.setIfAbsent('Cache-Control', 'no-store');
  headers.set(
    'Content-Length',
    String(range === undefined ? byteLength : range.end - range.start + 1),
  );
  headers.set('Accept-Ranges', 'bytes');
  const sendBody = input.method !== 'HEAD';
  if (range === undefined) {
    return { kind: 'full', status: 200, headers: headers.toRecord(), sendBody };
  }
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${byteLength}`);
  return { kind: 'partial', status: 206, headers: headers.toRecord(), range, sendBody };
}
