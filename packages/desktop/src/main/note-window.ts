import { TERMINAL_CLIS } from '@inkeep/openknowledge-core';
import { resolvedNewChatSettingsSchema } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import {
  NOTE_WINDOW_ENTRY_POINTS,
  type OkNoteWindowMainAction,
  type OkNoteWindowMainActionResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainIdentity, type BrainKey, brainKey } from '@inkeep/openknowledge-core/names';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { AppWindowId } from './app-windows/registry.ts';
import type { NoteWindowEntryPoint } from './note-window-registry.ts';
import { createNoteWindowTable } from './note-window-registry.ts';
import { recordNoteWindowOpened } from './note-window-telemetry.ts';
import type { VibrancyMaterial } from './reduced-transparency-handler.ts';
import type { PersistedWindowBounds } from './state-store.ts';

export interface NoteWindowNativeChromeOptions {
  readonly vibrancy?: VibrancyMaterial;
  readonly trafficLightPosition?: { readonly x: number; readonly y: number };
}

export function noteWindowNativeChromeOptions(
  platform: NodeJS.Platform,
): NoteWindowNativeChromeOptions {
  if (platform !== 'darwin') return {};
  return {
    vibrancy: 'window',
    trafficLightPosition: { x: 22, y: 17 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

type NoteWindowMainActionKind = OkNoteWindowMainAction['kind'];
const NOTE_WINDOW_MAIN_ACTION_KINDS = {
  'active-input': true,
  'agent-thread': true,
  'terminal-launch': true,
  'reveal-comments': true,
} satisfies Record<NoteWindowMainActionKind, true>;

function isNoteWindowMainActionKind(value: unknown): value is NoteWindowMainActionKind {
  return typeof value === 'string' && Object.hasOwn(NOTE_WINDOW_MAIN_ACTION_KINDS, value);
}

export function parseNoteWindowEntryPoint(value: unknown): NoteWindowEntryPoint {
  return NOTE_WINDOW_ENTRY_POINTS.find((entryPoint) => entryPoint === value) ?? 'tab-menu';
}

export function parseNoteWindowMainAction(value: unknown): OkNoteWindowMainAction | null {
  if (!isRecord(value) || !isNoteWindowMainActionKind(value.kind)) return null;

  if (value.kind === 'active-input') {
    if (
      typeof value.text !== 'string' ||
      typeof value.newTab !== 'boolean' ||
      typeof value.submit !== 'boolean' ||
      (value.target !== undefined && value.target !== 'agents')
    )
      return null;
    return {
      kind: 'active-input',
      text: value.text,
      newTab: value.newTab,
      submit: value.submit,
      ...(value.target === 'agents' ? { target: 'agents' as const } : {}),
    };
  }

  if (value.kind === 'agent-thread') {
    const newChatSettings =
      value.newChatSettings === null
        ? null
        : resolvedNewChatSettingsSchema.safeParse(value.newChatSettings).data;
    if (
      (value.agentSource !== 'registry' && value.agentSource !== 'custom') ||
      typeof value.agentId !== 'string' ||
      !isNullableString(value.prompt) ||
      !isNullableString(value.documentPath) ||
      !isNullableString(value.titleHint) ||
      newChatSettings === undefined
    )
      return null;
    return {
      kind: 'agent-thread',
      agentSource: value.agentSource,
      agentId: value.agentId,
      prompt: value.prompt,
      documentPath: value.documentPath,
      titleHint: value.titleHint,
      newChatSettings,
    };
  }

  if (value.kind === 'terminal-launch') {
    if (
      typeof value.prompt !== 'string' ||
      typeof value.cli !== 'string' ||
      !Object.hasOwn(TERMINAL_CLIS, value.cli) ||
      typeof value.stage !== 'boolean' ||
      (value.scratchPrompt !== undefined && typeof value.scratchPrompt !== 'string')
    )
      return null;
    const cli = value.cli as keyof typeof TERMINAL_CLIS;
    return {
      kind: 'terminal-launch',
      prompt: value.prompt,
      cli,
      stage: value.stage,
      ...(typeof value.scratchPrompt === 'string' ? { scratchPrompt: value.scratchPrompt } : {}),
    };
  }

  if (value.kind === 'reveal-comments') {
    if (
      typeof value.documentPath !== 'string' ||
      value.documentPath.trim() === '' ||
      (value.scope !== 'doc' && value.scope !== 'queue')
    )
      return null;
    return { kind: 'reveal-comments', documentPath: value.documentPath, scope: value.scope };
  }

  const exhaustiveKind: never = value.kind;
  return exhaustiveKind;
}

export function noteWindowTitle(path: DocumentPath): string {
  return escapeNameForDisplay(path);
}

export function resolveWindowBrainScope(args: {
  readonly editor:
    | { readonly projectPath?: string; readonly apiOrigin?: string }
    | null
    | undefined;
}): { projectPath: string | undefined; apiOrigin: string | undefined } {
  return { projectPath: args.editor?.projectPath, apiOrigin: args.editor?.apiOrigin };
}

export interface BrainShownChange {
  readonly brain: BrainIdentity;
  readonly shown: boolean;
}

export interface BrainPresence {
  showing(brain: BrainIdentity): readonly AppWindowId[];
  onBrainShown(listener: (change: BrainShownChange) => void): () => void;
}

export interface NoteWindowHandle {
  isDestroyed(): boolean;
  close(): void;
  on(event: 'closed', listener: () => void): unknown;
}

export type NoteWindowPlacement =
  | { readonly kind: 'where-it-was'; readonly bounds: PersistedWindowBounds }
  | { readonly kind: 'brain-default' }
  | { readonly kind: 'beside-sibling' };

export interface NoteWindowOpenRequest {
  readonly brain: BrainIdentity;
  readonly path: DocumentPath;
  readonly placement: NoteWindowPlacement;
}

export interface NoteWindowsDeps<W extends NoteWindowHandle> {
  readonly presence: BrainPresence;
  openWindow(request: NoteWindowOpenRequest): { readonly id: AppWindowId; readonly window: W };
  focusWindow(window: W): void;
  boundsOf(window: W): PersistedWindowBounds;
  deliverMainAction(target: AppWindowId, action: OkNoteWindowMainAction): void;
}

export interface NoteWindowRestoreEntry {
  readonly brain: BrainIdentity;
  readonly path: DocumentPath;
  readonly bounds?: PersistedWindowBounds;
}

export interface NoteWindowOpened {
  readonly outcome: 'created' | 'focused';
  readonly window: AppWindowId;
}

export interface NoteWindows {
  open(request: {
    readonly brain: BrainIdentity;
    readonly path: DocumentPath;
    readonly entryPoint?: NoteWindowEntryPoint;
  }): NoteWindowOpened;
  brainOf(window: AppWindowId): BrainIdentity | undefined;
  showDoc(window: AppWindowId, path: DocumentPath): boolean;
  focused(window: AppWindowId): void;
  restore(entries: readonly NoteWindowRestoreEntry[]): void;
  restorable(): readonly Required<NoteWindowRestoreEntry>[];
  forwardMainAction(from: AppWindowId, action: unknown): OkNoteWindowMainActionResult;
}

interface PutAwayWindow {
  readonly path: DocumentPath;
  readonly bounds: PersistedWindowBounds | null;
}

export function installNoteWindows<W extends NoteWindowHandle>(
  deps: NoteWindowsDeps<W>,
): NoteWindows {
  const table = createNoteWindowTable<W>();
  const putAway = new Map<
    BrainKey,
    { readonly brain: BrainIdentity; readonly windows: readonly PutAwayWindow[] }
  >();

  const placementFor = (brain: BrainIdentity, bounds: PersistedWindowBounds | null) =>
    bounds !== null
      ? ({ kind: 'where-it-was', bounds } as const)
      : table.ofBrain(brain).length > 0
        ? ({ kind: 'beside-sibling' } as const)
        : ({ kind: 'brain-default' } as const);

  const create = (
    brain: BrainIdentity,
    path: DocumentPath,
    bounds: PersistedWindowBounds | null,
  ): AppWindowId => {
    const made = deps.openWindow({ brain, path, placement: placementFor(brain, bounds) });
    table.add({ id: made.id, window: made.window, brain, path });
    made.window.on('closed', () => table.remove(made.id));
    return made.id;
  };

  const holdForLater = (brain: BrainIdentity, windows: readonly PutAwayWindow[]): void => {
    if (windows.length === 0) return;
    const key = brainKey(brain);
    putAway.set(key, { brain, windows: [...(putAway.get(key)?.windows ?? []), ...windows] });
  };

  const putAwayBrain = (brain: BrainIdentity): void => {
    const open = table.ofBrain(brain).filter((entry) => !entry.window.isDestroyed());
    holdForLater(
      brain,
      open.map((entry) => ({ path: entry.path, bounds: deps.boundsOf(entry.window) })),
    );
    for (const entry of open) {
      table.remove(entry.id);
      entry.window.close();
    }
  };

  const bringBack = (brain: BrainIdentity): void => {
    const key = brainKey(brain);
    const held = putAway.get(key);
    if (held === undefined) return;
    putAway.delete(key);
    for (const window of held.windows) create(held.brain, window.path, window.bounds);
  };

  deps.presence.onBrainShown(({ brain, shown }) => {
    if (shown) bringBack(brain);
    else putAwayBrain(brain);
  });

  return {
    open({ brain, path, entryPoint }) {
      const existing = table.findForDoc(brain, path);
      if (existing !== undefined && !existing.window.isDestroyed()) {
        deps.focusWindow(existing.window);
        table.touch(existing.id);
        return { outcome: 'focused', window: existing.id };
      }
      if (existing !== undefined) table.remove(existing.id);
      const window = create(brain, path, null);
      if (entryPoint !== undefined) recordNoteWindowOpened({ entryPoint });
      return { outcome: 'created', window };
    },
    brainOf: (window) => table.get(window)?.brain,
    showDoc: (window, path) => table.showDoc(window, path),
    focused(window) {
      table.touch(window);
    },
    restore(entries) {
      for (const entry of entries) {
        const bounds = entry.bounds ?? null;
        if (deps.presence.showing(entry.brain).length > 0) create(entry.brain, entry.path, bounds);
        else holdForLater(entry.brain, [{ path: entry.path, bounds }]);
      }
    },
    restorable: () =>
      table
        .all()
        .filter((entry) => !entry.window.isDestroyed())
        .map((entry) => ({
          brain: entry.brain,
          path: entry.path,
          bounds: deps.boundsOf(entry.window),
        })),
    forwardMainAction(from, action) {
      const entry = table.get(from);
      if (entry === undefined) return { ok: false, reason: 'not-note-window' };
      const parsed = parseNoteWindowMainAction(action);
      if (parsed === null) return { ok: false, reason: 'invalid-action' };
      const [target] = deps.presence.showing(entry.brain);
      if (target === undefined) return { ok: false, reason: 'project-not-open' };
      deps.deliverMainAction(target, parsed);
      return { ok: true };
    },
  };
}
