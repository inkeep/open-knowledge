import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { BrainCapacitySnapshot } from './brain-capacity.ts';

export type BrainUsageDocument = PublicApiOutputs['brains']['usage']['documents']['get'];

export type BrainUsageAsset = PublicApiOutputs['brains']['usage']['assets']['get'];

export type BrainUsageBreakdown = NonNullable<
  PublicApiOutputs['brains']['usage']['get']['breakdown']
>;

export type BrainSpaceCountedBreakdown = Omit<BrainUsageBreakdown, 'otherBytes'>;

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
  item: Pick<BrainUsageDocument | BrainUsageAsset, 'bytes' | 'historyBytes' | 'id'>,
): BrainSpaceListPosition {
  return { keptBytes: item.bytes + item.historyBytes, id: item.id };
}

export interface BrainSpaceReader {
  measure(): Promise<BrainSpaceMeasurement>;
  largestDocuments(request: BrainSpaceListRequest): Promise<BrainUsageDocument[]>;
  largestAssets(request: BrainSpaceListRequest): Promise<BrainUsageAsset[]>;
  documentCount(): Promise<number>;
  assetCount(): Promise<number>;
  document(documentId: string): Promise<BrainUsageDocument | undefined>;
  asset(assetId: string): Promise<BrainUsageAsset | undefined>;
}

export function breakdownOf({ capacity, breakdown }: BrainSpaceMeasurement): BrainUsageBreakdown {
  const counted = breakdown.textBytes + breakdown.historyBytes + breakdown.trashBytes;
  return { ...breakdown, otherBytes: Math.max(0, capacity.bytes - counted) };
}
