import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { BrainCapacitySnapshot } from './brain-capacity.ts';

export type BrainSpaceDocument = PublicApiOutputs['brains']['space']['documents']['get'];

export type BrainSpaceAsset = PublicApiOutputs['brains']['space']['assets']['get'];

export type BrainSpaceBreakdown = NonNullable<
  PublicApiOutputs['brains']['space']['get']['breakdown']
>;

export type BrainSpaceCountedBreakdown = Omit<BrainSpaceBreakdown, 'otherBytes'>;

export interface BrainSpaceMeasurement {
  readonly capacity: BrainCapacitySnapshot;
  readonly breakdown: BrainSpaceCountedBreakdown;
}

export interface BrainSpaceListPosition {
  readonly keptBytes: number;
  readonly id: string;
}

export interface BrainSpaceListRequest {
  readonly limit: number;
  readonly after?: BrainSpaceListPosition;
}

export function spaceListPositionOf(
  item: Pick<BrainSpaceDocument | BrainSpaceAsset, 'bytes' | 'historyBytes' | 'id'>,
): BrainSpaceListPosition {
  return { keptBytes: item.bytes + item.historyBytes, id: item.id };
}

export interface BrainSpaceReader {
  measure(): Promise<BrainSpaceMeasurement>;
  largestDocuments(request: BrainSpaceListRequest): Promise<BrainSpaceDocument[]>;
  largestAssets(request: BrainSpaceListRequest): Promise<BrainSpaceAsset[]>;
  documentCount(): Promise<number>;
  assetCount(): Promise<number>;
  document(documentId: string): Promise<BrainSpaceDocument | undefined>;
  asset(assetId: string): Promise<BrainSpaceAsset | undefined>;
}

export function breakdownOf({ capacity, breakdown }: BrainSpaceMeasurement): BrainSpaceBreakdown {
  const counted = breakdown.textBytes + breakdown.historyBytes + breakdown.trashBytes;
  return { ...breakdown, otherBytes: Math.max(0, capacity.bytes - counted) };
}
