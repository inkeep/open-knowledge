import type {
  AssetStore,
  CollaborationPersistence,
  HistoryCapability,
  HistoryStore,
  SeedStrategy,
  StoredHeadEntry,
  StoredHeadResult,
} from '../providers.ts';

export interface CapabilityProfile {
  readonly historyCapability: HistoryCapability;
  readonly seedStrategy: SeedStrategy;
  readonly hasAssetDedup: boolean;
  readonly hasAssetNameListing: boolean;
  readonly hasAssetHashRead: boolean;
  readonly servesStoredAssetPaths: boolean;
  readonly advancesContentGeneration: boolean;
}

export interface ConformanceTransport {
  readonly baseUrl: string;
  readonly projectApiUrl: string;
  request(url: string, init?: RequestInit): Promise<Response>;
}

export interface ConformanceContext {
  readonly baseUrl: string;
  readonly projectApiUrl: string;
  readonly profile: CapabilityProfile;
  readonly assetStore: AssetStore;
  request(url: string, init?: RequestInit): Promise<Response>;
  createDoc(): Promise<string>;
  editDoc(docName: string, markdown: string): Promise<HttpResult>;
  listHistory(docName: string, query?: Readonly<Record<string, string>>): Promise<HttpResult>;
  readVersion(docName: string, version: string): Promise<HttpResult>;
  newestVersion(docName: string): Promise<string | null>;
  restore(docName: string, version: string): Promise<HttpResult>;
  pathOf(docName: string): string;
  readContent(path: string): Promise<HttpResult>;
  readContentById(documentId: string): Promise<HttpResult>;
  lookupMeta(path: string): Promise<HttpResult>;
  lookupMetaOfName(docName: string): Promise<HttpResult>;
  readMeta(documentId: string): Promise<HttpResult>;
  isDocLoaded(docName: string): Promise<boolean>;
  readStoredHeads(): Promise<readonly StoredHeadEntry[]>;
  readStoredHead(docName: string): Promise<StoredHeadResult>;
  contentGeneration(): Promise<number>;
}

export type ConformanceProbes = Pick<
  ConformanceContext,
  'isDocLoaded' | 'readStoredHeads' | 'readStoredHead' | 'contentGeneration' | 'assetStore'
>;

export interface ConformanceBox {
  readonly transport: ConformanceTransport;
  readonly profile: CapabilityProfile;
  readonly probes: ConformanceProbes;
  stop(): Promise<void>;
}

export interface HttpResult {
  readonly status: number;
  readonly body: unknown;
}

export interface UniversalExpectation {
  readonly kind: 'universal';
  readonly id: string;
  run(ctx: ConformanceContext): Promise<void>;
}

export interface CapabilityExpectation {
  readonly kind: 'capability';
  readonly id: string;
  engages(profile: CapabilityProfile): boolean;
  whenEngaged(ctx: ConformanceContext): Promise<void>;
  whenStoodDown(ctx: ConformanceContext): Promise<void>;
}

export type Expectation = UniversalExpectation | CapabilityExpectation;

export function universalExpectation(
  spec: Omit<UniversalExpectation, 'kind'>,
): UniversalExpectation {
  return { kind: 'universal', ...spec };
}

export function capabilityExpectation(
  spec: Omit<CapabilityExpectation, 'kind'>,
): CapabilityExpectation {
  return { kind: 'capability', ...spec };
}

export function profileOf(
  seams: {
    readonly historyStore: HistoryStore;
    readonly collaborationPersistence: CollaborationPersistence;
    readonly assetStore: AssetStore;
  },
  declared: Pick<CapabilityProfile, 'servesStoredAssetPaths' | 'advancesContentGeneration'>,
): CapabilityProfile {
  return {
    historyCapability: seams.historyStore.capability,
    seedStrategy: seams.collaborationPersistence.seedStrategy,
    hasAssetDedup: typeof seams.assetStore.findDuplicate === 'function',
    hasAssetNameListing: typeof seams.assetStore.listNames === 'function',
    hasAssetHashRead: typeof seams.assetStore.readSha256 === 'function',
    servesStoredAssetPaths: declared.servesStoredAssetPaths,
    advancesContentGeneration: declared.advancesContentGeneration,
  };
}

export const FOLDER_HOST_CAPABILITY_PROFILE = {
  historyCapability: 'checkpoint-history',
  seedStrategy: 'store-binary-is-identity',
  hasAssetDedup: true,
  hasAssetNameListing: true,
  hasAssetHashRead: true,
  servesStoredAssetPaths: true,
  advancesContentGeneration: true,
} as const satisfies CapabilityProfile;

export const CLOUD_CAPABILITY_PROFILE = {
  historyCapability: 'checkpoint-history',
  seedStrategy: 'store-binary-is-identity',
  hasAssetDedup: true,
  hasAssetNameListing: false,
  hasAssetHashRead: false,
  servesStoredAssetPaths: false,
  advancesContentGeneration: false,
} as const satisfies CapabilityProfile;
