import {
  type AcpToolIdentity,
  openKnowledgeToolName,
  stringField,
  unwrapMcpInput,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { OPEN_KNOWLEDGE_MCP_WRITE_TOOLS } from '@inkeep/openknowledge-core/constants/mcp';
import { useSyncExternalStore } from 'react';
import type { RenderedToolCall } from '@/lib/acp/thread-event-model';
import type { Brain } from '@/lib/brain-paths';
import { localItem } from '@/lib/browser-storage/web-storage';

const followPrefItem = localItem('ok-acp-follow-file-v1', {
  per: 'app',
  because: 'the Follow choice is a preference for this computer, not for a brain or an account',
});

const followPrefListeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: mirrors the one Follow choice this computer keeps in local storage.
let followPref: boolean | null = null;

function followPrefFromStored(value: string | null): boolean {
  return value !== '0';
}

function notifyFollowPrefListeners(): void {
  for (const listener of followPrefListeners) listener();
}

export function loadFollowFilePref(): boolean {
  followPref ??= followPrefFromStored(followPrefItem.read());
  return followPref;
}

export function saveFollowFilePref(enabled: boolean): void {
  followPref = enabled;
  followPrefItem.write(enabled ? '1' : '0');
  notifyFollowPrefListeners();
}

function subscribeFollowFilePref(listener: () => void): () => void {
  followPrefListeners.add(listener);
  return () => followPrefListeners.delete(listener);
}

if (typeof globalThis.addEventListener === 'function') {
  followPrefItem.watch((value) => {
    followPref = followPrefFromStored(value);
    notifyFollowPrefListeners();
  });
}

export function useFollowFilePref(): boolean {
  return useSyncExternalStore(subscribeFollowFilePref, loadFollowFilePref, loadFollowFilePref);
}

export function sanitizeDocName(docName: string): string | null {
  if (docName === '' || docName.startsWith('/') || docName.startsWith('\\')) return null;
  const segments = docName.split('/');
  if (segments.some((s) => s === '' || s.startsWith('.'))) return null;
  return docName;
}

export function docNameFromAbsolutePath(path: string, workspace: Brain): string | null {
  const sep = workspace.pathSeparator;
  const normalize = (p: string): string => (sep === '\\' ? p.replaceAll('\\', '/') : p);
  const root = normalize(workspace.contentDir).replace(/\/$/, '');
  const normalized = normalize(path);
  if (!normalized.startsWith(`${root}/`)) return null;
  const relative = normalized.slice(root.length + 1);
  const match = /\.(md|mdx)$/.exec(relative);
  if (match === null) return null;
  return sanitizeDocName(relative.slice(0, -match[0].length));
}

const OK_MCP_WRITE_TOOLS: ReadonlySet<string> = new Set(OPEN_KNOWLEDGE_MCP_WRITE_TOOLS);

function mcpDocTarget(
  rawInput: unknown,
  identity: AcpToolIdentity | null,
  toolKind: RenderedToolCall['toolKind'],
): string | null {
  const tool = openKnowledgeToolName(identity);
  if (tool === null || tool === 'delete') return null;
  const args = unwrapMcpInput(rawInput)?.args;
  if (args === undefined) return null;
  const document =
    typeof args.document === 'object' && args.document !== null
      ? (args.document as Record<string, unknown>)
      : null;
  let lastBatchEntry: Record<string, unknown> | null = null;
  if (Array.isArray(args.documents)) {
    for (let i = args.documents.length - 1; i >= 0; i--) {
      const entry: unknown = args.documents[i];
      if (typeof entry === 'object' && entry !== null) {
        lastBatchEntry = entry as Record<string, unknown>;
        break;
      }
    }
  }
  const structural =
    (document !== null ? stringField(document, 'path') : null) ??
    (lastBatchEntry !== null ? stringField(lastBatchEntry, 'path') : null) ??
    stringField(args, 'to');
  if (structural !== null) {
    return sanitizeDocName(structural.replace(/\.(md|mdx)$/, ''));
  }
  const flat = stringField(args, 'docName');
  if (flat === null) return null;
  const isKnownWrite = OK_MCP_WRITE_TOOLS.has(tool);
  const isWriteToolKind = toolKind === 'edit' || toolKind === 'move';
  if (!isKnownWrite && !isWriteToolKind) return null;
  return sanitizeDocName(flat.replace(/\.(md|mdx)$/, ''));
}

export function followTargetFromToolCall(
  call: Pick<RenderedToolCall, 'toolKind' | 'locations' | 'rawInput' | 'identity'>,
  workspace: Brain | null,
): string | null {
  if (call.toolKind === 'delete') return null;
  const mcp = mcpDocTarget(call.rawInput, call.identity, call.toolKind);
  if (mcp !== null) return mcp;
  if (workspace === null) return null;
  if (call.toolKind !== 'edit' && call.toolKind !== 'move') return null;
  for (let i = call.locations.length - 1; i >= 0; i--) {
    const location = call.locations[i];
    if (location === undefined) continue;
    const docName = docNameFromAbsolutePath(location.path, workspace);
    if (docName === null) continue;
    return docName;
  }
  return null;
}

export interface FollowNavState {
  readonly lastFollowed: string | null;
  readonly yielded: boolean;
  readonly reArmed: boolean;
}

export const INITIAL_FOLLOW_NAV_STATE: FollowNavState = {
  lastFollowed: null,
  yielded: false,
  reArmed: false,
};

export function decideFollowNavigation(
  followTarget: string | null,
  currentDoc: string | null,
  state: FollowNavState,
): { navigateTo: string | null; state: FollowNavState } {
  if (followTarget === null) return { navigateTo: null, state };
  if (state.lastFollowed === followTarget) return { navigateTo: null, state };
  const offTrack =
    state.lastFollowed !== null &&
    currentDoc !== null &&
    currentDoc !== state.lastFollowed &&
    currentDoc !== followTarget;
  if (offTrack && !state.reArmed) {
    return { navigateTo: null, state: { ...state, yielded: true } };
  }
  if (state.yielded && !state.reArmed) return { navigateTo: null, state };
  const next: FollowNavState = { lastFollowed: followTarget, yielded: false, reArmed: false };
  if (currentDoc === followTarget) return { navigateTo: null, state: next };
  return { navigateTo: followTarget, state: next };
}

export function latestFollowTarget(
  items: ReadonlyArray<{ kind: string; role?: string }>,
  workspace: Brain | null,
): string | null {
  let target: string | null = null;
  for (const item of items) {
    if (item.kind === 'message' && item.role === 'user') {
      target = null;
      continue;
    }
    if (item.kind !== 'tool_call') continue;
    const resolved = followTargetFromToolCall(item as RenderedToolCall, workspace);
    if (resolved !== null) target = resolved;
  }
  return target;
}
