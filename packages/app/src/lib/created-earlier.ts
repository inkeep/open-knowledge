import { compareTimes } from './time';

export interface CreatedRecord {
  readonly createdAt: string;
  readonly id: string;
}

export function createdEarlier(left: CreatedRecord, right: CreatedRecord): number {
  return (
    compareTimes(left.createdAt, right.createdAt) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export function firstCreated<T extends CreatedRecord>(records: readonly T[]): T | undefined {
  return records.toSorted(createdEarlier)[0];
}
