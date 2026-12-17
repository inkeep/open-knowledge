import type { IndexedBrain, IndexedWorkspace } from '@inkeep/openknowledge-core';
import type {
  CreateLocalBrainReply,
  CreateLocalBrainRequest,
  FolderSyncReply,
  FolderSyncRequest,
} from '@inkeep/openknowledge-core/server';
import type { BrainDeleteRequest, BrainDeletion } from '@inkeep/openknowledge-core/shell-bridge';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { BrainToolDefinition } from '../definitions.ts';
import type { FederatedApiCall, ForwardedAgentIdentity } from '../generated/binding/types.ts';
import type { BrainName, BrainResolution } from '../shared/brain.ts';
import type { ToolError } from '../shared/schemas.ts';
import type { SkillsHintRequest } from '../shared/skills-hint.ts';
import type { AgentAccessRoute } from './agent-access-diagnostics.ts';

export type { FederatedApiCall, ForwardedAgentIdentity } from '../generated/binding/types.ts';

export interface FederatedBrain extends BrainName {
  readonly id: string;
  readonly projectId?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly folder?: string;
  readonly url?: string;
}

export interface FederatedClient {
  readonly name?: string;
  readonly version?: string;
}

export interface ForwardedToolCall {
  readonly identity?: ForwardedAgentIdentity;
  readonly tool: string;
  readonly readOnly: boolean;
  readonly arguments: Record<string, unknown>;
  readonly client: FederatedClient | undefined;
  readonly skillsHint?: SkillsHintRequest;
  readonly signal: AbortSignal;
}

export interface FederatedRelayCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly client: FederatedClient | undefined;
  readonly readOnly: boolean;
  readonly skillsHint?: SkillsHintRequest;
  readonly signal: AbortSignal;
}

interface FederatedRelayServer {
  toolListChanged(): void;
  onInitialized?(listener: (client: { readonly name: string } | undefined) => void): void;
}

export interface FederatedRelay {
  call(call: FederatedRelayCall): Promise<CallToolResult | undefined>;
  withFallback?(
    answer: (brains: FederatedBrains) => Promise<CallToolResult>,
  ): Promise<CallToolResult>;
  listTools?(): Promise<{ readonly tools: readonly unknown[] } | undefined>;
  attach?(server: FederatedRelayServer): void;
}

export interface FederatedDeviceSettings {
  readonly definition: BrainToolDefinition & { readonly name: 'settings' };
  readonly inputJsonSchema: z.core.JSONSchema.JSONSchema;
  readonly outputJsonSchema: z.core.JSONSchema.JSONSchema;
  handles(args: Record<string, unknown>): boolean;
  answer(args: Record<string, unknown>): Promise<CallToolResult>;
}

export interface FederatedServeOptions {
  readonly identity?: ForwardedAgentIdentity;
  readonly relay?: FederatedRelay;
  readonly listChanged?: boolean;
  readonly skillsHints?: boolean;
  readonly unmarkedSkillsHint?: SkillsHintRequest;
  readonly projectIndex?: () => Promise<readonly IndexedBrain[] | undefined>;
  readonly workspaceIndex?: () => Promise<readonly IndexedWorkspace[] | undefined>;
  readonly route?: AgentAccessRoute;
  readonly instructions?: string;
  readonly cloudHosted?: true;
  readonly deviceSettings?: FederatedDeviceSettings;
}

export type SyncedFolderTrashAnswer =
  | { readonly kind: 'already-gone' }
  | { readonly kind: 'moved' }
  | { readonly kind: 'not-moved'; readonly detail: string };

export type SyncStopRefusal = 'busy' | 'not-stopped' | 'cleanup-failed' | 'changed';

export interface SyncedFolder {
  readonly path: string | null;
  withSyncOff<T>(
    run: () => Promise<T>,
    signal: AbortSignal,
    refused: (reason: SyncStopRefusal) => T,
  ): Promise<T>;
  probe(): Promise<'present' | 'missing' | 'changed' | 'unknown'>;
  readonly moveToTrash: (() => Promise<SyncedFolderTrashAnswer>) | null;
}

type BrainLookupResult = BrainResolution<FederatedBrain> | 'list' | undefined;

export interface FederatedBrains {
  list(options: {
    readonly fresh: boolean;
    readonly fallback?: 'after-lookup';
  }): Promise<readonly FederatedBrain[]>;
  call(project: FederatedBrain, call: ForwardedToolCall): Promise<CallToolResult>;
  selectorError?(selector: string): ToolError | undefined;
  findById?(id: string): Promise<BrainLookupResult>;
  qualified?(selector: string): Promise<BrainLookupResult>;
  defaultProject?(): Promise<BrainResolution<FederatedBrain>>;
  current?(): Promise<FederatedBrain | undefined>;
  folderBound?(project: FederatedBrain): Promise<boolean>;
  resolve?(
    selector: string | undefined,
    purpose?: 'delete',
  ): Promise<BrainResolution<FederatedBrain> | undefined>;
  formerAlias?(selector: string): Promise<FederatedBrain | undefined>;
  notices?(selector?: string): readonly string[];
  takeNotices?(): readonly string[];
  readonly unknownProjectHint?: string;
  callApi?(call: FederatedApiCall): Promise<unknown>;
  callAccount?(call: ForwardedToolCall): Promise<CallToolResult>;
  createLocalBrain?(request: CreateLocalBrainRequest): Promise<CreateLocalBrainReply>;
  folderSync?(request: FolderSyncRequest, signal: AbortSignal): Promise<FolderSyncReply>;
  deleteLocalBrain?(request: BrainDeleteRequest): Promise<BrainDeletion>;
  syncedFolder?(brain: FederatedBrain): SyncedFolder | undefined;
}

export type FederatedMcpFetch = (
  request: Request,
  body: unknown,
  brains: FederatedBrains,
  options?: FederatedServeOptions,
) => Promise<Response>;
