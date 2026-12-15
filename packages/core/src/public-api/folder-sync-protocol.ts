import type {
  FolderSyncOperationRefusalReason,
  FolderSyncReceipt,
} from './families/folder-sync.ts';
import type { OpenEnum } from './response-enum.ts';

export type FolderSyncTerminalOutcome =
  | {
      readonly operationId: string;
      readonly operationHash: string;
      readonly state: 'applied';
      readonly receipt: FolderSyncReceipt;
    }
  | {
      readonly operationId: string;
      readonly operationHash: string;
      readonly state: 'refused';
      readonly reason: OpenEnum<FolderSyncOperationRefusalReason>;
    };

export interface FolderSyncTerminalSummary {
  readonly batchId: string;
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly sequence: number;
  readonly manifestHash: string;
  readonly operations: readonly FolderSyncTerminalOutcome[];
}

export function folderSyncCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(folderSyncCanonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Readonly<Record<string, unknown>>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${folderSyncCanonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
