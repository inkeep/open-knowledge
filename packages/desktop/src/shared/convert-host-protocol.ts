import type {
  CloudConvertBlocker,
  CloudConvertInclude,
  CloudConvertPathSample,
  CloudConvertStaysLocalItem,
  CloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainSettingsList, SettingValues } from '@inkeep/openknowledge-core/settings';

export interface ConvertBrainRef {
  readonly kind: 'folder' | 'app-only';
  readonly projectDir: string;
  readonly contentDir: string | null;
  readonly name: string;
}

export type ConvertBrainSettings = Partial<SettingValues<BrainSettingsList>>;

export interface ConvertInventory {
  readonly projectName: string;
  readonly projectDescription: string;
  readonly counts: {
    readonly documents: number;
    readonly historyEntries: number;
    readonly comments: number;
    readonly attachments: number;
  };
  readonly privateCommentsFromOthers: number;
  readonly readOnlyPages: CloudConvertPathSample;
  readonly staysLocal: readonly CloudConvertStaysLocalItem[];
  readonly blockers: readonly CloudConvertBlocker[];
  readonly waiting: CloudConvertWaiting;
  readonly settings: ConvertBrainSettings;
}

interface ConvertOwnerIds {
  readonly ids: readonly string[];
}

interface ConvertAttachment {
  readonly relPath: string;
  readonly absPath: string;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly skillFile?: true;
}

export interface ConvertReceipt {
  readonly formatVersion: number;
  readonly digest: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly documents: readonly { readonly documentId: string; readonly digest: string }[];
}

export interface ConvertFolderSyncFile {
  readonly relPath: string;
  readonly size: number;
}

export interface ConvertExportSummary {
  readonly manifestFile: string;
  readonly batchFiles: readonly string[];
  readonly attachments: readonly ConvertAttachment[];
  readonly folderSyncFiles: readonly ConvertFolderSyncFile[];
  readonly localOnlyAttachments: readonly string[];
  readonly keptAttachments: readonly string[];
  readonly seedFile: string | null;
  readonly seedDocuments: number;
  readonly settings: ConvertBrainSettings;
  readonly waiting: CloudConvertWaiting;
  readonly storageBytes: ConvertStorageBytes;
}

export interface ConvertStorageBytes {
  readonly documentStorage: number;
  readonly assetStorage: number;
}

interface ConvertConversionRecord {
  readonly state: 'converting' | 'converted';
  readonly projectUrl: string;
  readonly cloudProjectId: string;
  readonly attemptId: string;
}

interface ConvertSeedResult {
  readonly seededDocuments: number;
  readonly seededAssets: number;
  readonly changedDocuments: number;
  readonly held: readonly string[];
  readonly holdsNotCarried: readonly string[];
  readonly notConnected: CloudConvertWaiting;
  readonly stranded: CloudConvertWaiting;
}

export type ConvertHostRequest =
  | {
      readonly kind: 'inventory';
      readonly project: ConvertBrainRef;
      readonly maxFileBytes: number;
    }
  | { readonly kind: 'owner-ids'; readonly project: ConvertBrainRef }
  | {
      readonly kind: 'mark';
      readonly project: ConvertBrainRef;
      readonly state: 'converting' | 'converted';
      readonly projectUrl: string;
      readonly cloudProjectId: string;
      readonly attemptId: string;
    }
  | { readonly kind: 'clear'; readonly project: ConvertBrainRef }
  | { readonly kind: 'read-conversion'; readonly project: ConvertBrainRef }
  | {
      readonly kind: 'export';
      readonly project: ConvertBrainRef;
      readonly ownerLocalIds: readonly string[];
      readonly include: CloudConvertInclude;
      readonly outDir: string;
      readonly maxFileBytes: number;
    }
  | {
      readonly kind: 'expected-receipt';
      readonly manifestFile: string;
      readonly batchFiles: readonly string[];
      readonly ownerSubject: string;
    }
  | {
      readonly kind: 'seed';
      readonly stateDir: string;
      readonly workspaceId: string;
      readonly folder: string;
      readonly attemptId: string;
      readonly seedFile: string;
      readonly localOnly: readonly string[];
      readonly keptAttachments: readonly string[];
      readonly assets: readonly {
        readonly relPath: string;
        readonly assetId: string | null;
        readonly sha256: string;
        readonly byteLength: number;
      }[];
    };

export interface ConvertHostResults {
  readonly inventory: ConvertInventory;
  readonly 'owner-ids': ConvertOwnerIds;
  readonly mark: null;
  readonly clear: null;
  readonly 'read-conversion': ConvertConversionRecord | null;
  readonly export: ConvertExportSummary;
  readonly 'expected-receipt': ConvertReceipt;
  readonly seed: ConvertSeedResult;
}

export interface ConvertHostError {
  readonly name: string;
  readonly message: string;
  readonly code: string | null;
}

export type ConvertHostIncoming =
  | {
      readonly type: 'request';
      readonly id: string;
      readonly request: ConvertHostRequest;
      readonly nativeBindingRoot: string | null;
    }
  | { readonly type: 'shutdown' };

export type ConvertHostOutgoing =
  | {
      readonly type: 'progress';
      readonly id: string;
      readonly done: number;
      readonly total: number;
    }
  | { readonly type: 'response'; readonly id: string; readonly ok: true; readonly result: unknown }
  | {
      readonly type: 'response';
      readonly id: string;
      readonly ok: false;
      readonly error: ConvertHostError;
    };
