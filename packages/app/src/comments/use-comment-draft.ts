import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { getBranchSnapshot, subscribeToBranch } from '@/lib/current-branch-store';
import { pageBrainKey, subscribePageBrain } from '@/lib/storage-scope';
import { type CommentAudience, normalizeCommentDraftAudience } from './comment-audience';
import { registerCommentDraftFlush } from './comment-draft-lifecycle';
import {
  clearCommentDraft,
  commentDraftStorageFailure,
  enqueueCommentOperation,
  loadCommentDraftState,
  openCommentDraftSession,
  sameCommentDraftScope,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
  subscribeCommentDraftChanges,
} from './comment-draft-repository';
import { resolveCommentDraftBackendId } from './comment-draft-scope';
import { announceCommentOutboxEnqueued } from './outbox-enqueued';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';

type Scope = Parameters<typeof openCommentDraftSession>[0];
type Session = Awaited<ReturnType<typeof openCommentDraftSession>>;
type DraftInput = Parameters<typeof saveCommentDraft>[1];
type Value = DraftInput['value'];
export type CommentDraftOptions = Omit<DraftInput, 'value'> & {
  initialValue?: Value;
  audience?: CommentAudience;
  enabled?: boolean;
};

const emptyValue: Value = { body: '', mentions: [] };
const scopes = new Map<string, Scope>();
const acknowledgedValues = new Map<string, { scope: Scope | null; value: string }>();
subscribeCommentDraftChanges((event) => {
  if (event.kind !== 'purged') return;
  for (const [key, entry] of acknowledgedValues) {
    if (
      entry.scope?.backendId === event.backendId &&
      entry.scope.principalId === event.principalId
    ) {
      acknowledgedValues.delete(key);
    }
  }
});

export function useCommentDraftScope(): Scope | null {
  const context = useOptionalDocumentContext();
  const branch = useSyncExternalStore(subscribeToBranch, getBranchSnapshot, () => null);
  const backendId = useSyncExternalStore(
    subscribePageBrain,
    resolveCommentDraftBackendId,
    () => undefined,
  );
  const brainKey = useSyncExternalStore(subscribePageBrain, pageBrainKey, () => null);
  const principalId = context?.principal?.id;
  if (!principalId || !brainKey || !backendId || typeof window === 'undefined') return null;
  const candidate: Scope = {
    backendId,
    brainKey,
    principalId,
    ...(branch ? { branch } : {}),
  };
  const key = JSON.stringify(candidate);
  const existing = scopes.get(key);
  if (existing) return existing;
  scopes.set(key, candidate);
  return candidate;
}

class DraftController {
  private listeners = new Set<() => void>();
  private session: Session | null = null;
  private diskRevision: number | null = null;
  private persistedRevision = 0;
  private started: Promise<void> | null = null;
  private saving: Promise<void> | null = null;
  private id: string;
  private unregisterFlush: (() => void) | null = null;
  private invalidated = false;
  private active = false;
  private originalMessage: DraftInput['originalMessage'];
  state: {
    value: Value;
    revision: number;
    restored: boolean;
    ready: boolean;
    error: Error | null;
    originalMessage: DraftInput['originalMessage'];
    dirty: boolean;
    acknowledged: boolean;
    waitingOn: 'account' | null;
  };

  readonly key: string;
  readonly scope: Scope | null;
  private options: CommentDraftOptions;

  constructor(key: string, scope: Scope | null, options: CommentDraftOptions) {
    this.key = key;
    this.scope = scope;
    this.options = options;
    this.id = options.id;
    this.originalMessage = options.originalMessage;
    this.state = {
      value: this.withAudience(options.initialValue ?? emptyValue),
      revision: 0,
      restored: false,
      ready: false,
      error: null,
      originalMessage: options.originalMessage,
      dirty: false,
      acknowledged: false,
      waitingOn: null,
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;
  watch = () => {
    this.active = true;
    const unsubscribe = subscribeCommentDraftChanges((event) => {
      if (
        event.kind !== 'purged' ||
        event.backendId !== this.scope?.backendId ||
        event.principalId !== this.scope.principalId
      )
        return;
      this.invalidated = true;
      this.update({ value: emptyValue, dirty: false, restored: false });
    });
    return () => {
      this.active = false;
      unsubscribe();
    };
  };
  dispose = () => {
    this.unregisterFlush?.();
    this.unregisterFlush = null;
  };
  private withAudience(value: Value): Value {
    const audience = this.options.audience;
    return audience === undefined ? value : normalizeCommentDraftAudience(audience, value);
  }
  private derived(next: typeof this.state): typeof this.state {
    const unsaved = !this.invalidated && next.revision !== this.persistedRevision;
    return {
      ...next,
      dirty: next.dirty && this.canPersist(),
      waitingOn: this.awaitsAccount() && unsaved ? 'account' : null,
    };
  }
  private update(patch: Partial<typeof this.state>) {
    this.state = this.derived({ ...this.state, ...patch });
    if (this.active && this.state.dirty && !this.unregisterFlush)
      this.unregisterFlush = registerCommentDraftFlush(this.flush);
    if (!this.state.dirty) this.dispose();
    for (const listener of this.listeners) listener();
  }
  canPersist(): boolean {
    return this.scope !== null && this.options.enabled !== false;
  }
  private awaitsAccount(): boolean {
    return this.scope === null && this.options.enabled !== false;
  }
  hasUnsavedValue(): boolean {
    return !this.invalidated && this.state.revision !== this.persistedRevision;
  }
  private failed(error: unknown): never {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.update({ error: failure });
    throw failure;
  }
  start = (): Promise<void> => {
    if (this.started) return this.started;
    if (this.unreadable) return Promise.reject(this.state.error);
    this.started = this.initialize();
    return this.started;
  };
  get unreadable() {
    return (
      !this.invalidated &&
      this.session !== null &&
      !this.state.ready &&
      this.state.error !== null &&
      commentDraftStorageFailure(this.state.error) === 'schema'
    );
  }
  setAside = async (beforeDismiss: () => void) => {
    if (!this.unreadable || !this.session) return;
    const revision = await setAsideUnreadableCommentDraft(this.session, this.id);
    if (this.invalidated) return;
    if (revision === null && !this.hasUnsavedValue()) {
      this.started = this.initialize(beforeDismiss);
      return this.started;
    }
    this.diskRevision = revision;
    this.started = Promise.resolve();
    this.markReady(beforeDismiss);
    await this.flush();
  };
  private markReady(beforeDismiss?: () => void) {
    if (this.active) beforeDismiss?.();
    this.update({ ready: true, error: null });
  }
  private async initialize(beforeDismiss?: () => void) {
    if (!this.scope || this.options.enabled === false) return;
    try {
      this.session = await openCommentDraftSession(this.scope);
      const loaded = await loadCommentDraftState(this.session, this.id);
      if (this.invalidated) return;
      const record = loaded.record;
      this.diskRevision = loaded.revision;
      if (record && this.state.revision === 0) {
        this.originalMessage = record.originalMessage;
        const acknowledged =
          acknowledgedValues.get(this.key)?.value === JSON.stringify(record.value);
        const value = this.withAudience(record.value);
        const changed = !acknowledged && value !== record.value;
        this.update({
          acknowledged,
          value,
          revision: changed ? 1 : 0,
          dirty: changed,
          restored: true,
          originalMessage: record.originalMessage,
        });
      }
      this.markReady(beforeDismiss);
    } catch (error) {
      this.started = null;
      this.failed(error);
    }
  }
  get draftId(): string {
    return this.options.id;
  }
  carryUnscoped(value: Value, revision: number) {
    this.state = this.derived({
      ...this.state,
      value: this.withAudience(value),
      revision,
      dirty: true,
    });
  }
  setValue = (value: Value) => {
    if (this.invalidated) return;
    this.update({
      value: this.withAudience(value),
      revision: this.state.revision + 1,
      dirty: true,
      acknowledged: false,
    });
    void this.flush().catch(() => {});
  };
  flush = async (): Promise<void> => {
    if (
      this.invalidated ||
      this.options.enabled === false ||
      this.state.revision === this.persistedRevision
    )
      return;
    if (this.awaitsAccount()) throw new Error('Comment recovery is waiting for the account.');
    try {
      await this.start();
      if (!this.session) throw new Error('Comment recovery identity is unavailable.');
      if (this.saving) {
        await this.saving;
        return this.flush();
      }
      this.saving = this.saveLatest();
      try {
        await this.saving;
      } finally {
        this.saving = null;
      }
    } catch (error) {
      this.failed(error);
    }
  };
  private async saveLatest() {
    const session = this.session;
    if (!session) return;
    while (!this.invalidated && this.persistedRevision !== this.state.revision) {
      const { value, revision } = this.state;
      if (value.body.length === 0) {
        if (this.diskRevision !== null) {
          const cleared = await clearCommentDraft(session, this.id, this.diskRevision);
          if (!cleared) throw new Error('Another window changed this comment.');
          this.diskRevision += 1;
        }
      } else {
        const result = await saveCommentDraft(
          session,
          {
            ...this.options,
            id: this.id,
            value,
            originalMessage: this.originalMessage,
          },
          this.diskRevision,
        );
        this.id = result.record.id;
        this.diskRevision = result.record.revision;
      }
      this.persistedRevision = revision;
      this.update({ error: null, dirty: this.persistedRevision !== this.state.revision });
    }
  }
  clearSubmitted = (revision: number): Promise<boolean> => this.clearValue(revision, true);
  discard = async (revision: number): Promise<boolean> => {
    try {
      return await this.clearValue(revision, false);
    } catch {
      return false;
    }
  };
  private async clearValue(revision: number, submitted: boolean): Promise<boolean> {
    if (revision !== this.state.revision) return false;
    if (submitted) {
      acknowledgedValues.set(this.key, {
        scope: this.scope,
        value: JSON.stringify(this.state.value),
      });
      this.update({ acknowledged: true });
    }
    if (!this.scope) {
      this.persistedRevision = revision;
      this.update({ value: emptyValue, restored: false, dirty: false, error: null });
      return true;
    }
    try {
      await this.flush();
      if (revision !== this.state.revision) return false;
      if (this.session && this.diskRevision !== null) {
        const session = this.session;
        const diskRevision = this.diskRevision;
        this.saving = (async () => {
          if (!(await clearCommentDraft(session, this.id, diskRevision))) {
            throw new Error('Another window changed this comment.');
          }
          this.diskRevision = diskRevision + 1;
        })();
        try {
          await this.saving;
        } finally {
          this.saving = null;
        }
      }
      if (revision !== this.state.revision) return false;
      acknowledgedValues.delete(this.key);
      this.update({
        value: { ...this.state.value, body: '', mentions: [] },
        restored: false,
        acknowledged: false,
      });
      return true;
    } catch (error) {
      this.failed(error);
    }
  }
  enqueue = async (
    revision: number,
    operation: CommentOperation,
    anchor?: { from: number; to: number; text: string },
    {
      onQueued,
      ...queueOptions
    }: { readonly writesMark?: boolean; readonly onQueued?: () => void } = {},
  ): Promise<boolean> => {
    if (revision !== this.state.revision) return false;
    await this.flush();
    if (revision !== this.state.revision || !this.session || this.diskRevision === null)
      return false;
    const session = this.session;
    const diskRevision = this.diskRevision;
    const { record, replaced } = await enqueueCommentOperation(
      session,
      this.id,
      diskRevision,
      operation,
      anchor,
      queueOptions,
    );
    reportOutboxRecordTransition(operation.operationId, 'queued', 'enqueued');
    for (const operationId of replaced)
      reportOutboxRecordTransition(operationId, 'discarded', 'replaced');
    this.diskRevision = diskRevision + 1;
    this.persistedRevision = revision;
    flushSync(() => {
      announceCommentOutboxEnqueued({ scope: session.scope, record, replaced });
      if (revision === this.state.revision) {
        this.update({
          value: { ...this.state.value, body: '', mentions: [] },
          restored: false,
          dirty: false,
          acknowledged: false,
          error: null,
        });
      }
      onQueued?.();
    });
    return true;
  };
}

export function useCommentDraft(options: CommentDraftOptions) {
  const scope = useCommentDraftScope();
  const key = JSON.stringify([
    scope,
    options.id,
    options.docId,
    options.enabled !== false,
    options.audience?.canChoose,
  ]);
  const [controller, setController] = useState(() => new DraftController(key, scope, options));
  if (controller.key !== key) {
    const next = new DraftController(key, scope, options);
    const identityJustResolved = controller.scope === null && scope !== null;
    const branchJustResolved =
      controller.scope !== null &&
      scope !== null &&
      controller.scope.backendId === scope.backendId &&
      controller.scope.brainKey === scope.brainKey &&
      controller.scope.principalId === scope.principalId &&
      controller.scope.branch === undefined &&
      scope.branch !== undefined;
    const sameOwner =
      controller.scope === null ||
      (scope !== null && sameCommentDraftScope(controller.scope, scope));
    const sameDraftRebound = controller.draftId === options.id && sameOwner;
    if (
      (identityJustResolved || branchJustResolved || sameDraftRebound) &&
      controller.hasUnsavedValue()
    ) {
      next.carryUnscoped(controller.state.value, controller.state.revision);
    }
    setController(next);
  }
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  useEffect(() => {
    const unwatch = controller.watch();
    void controller
      .start()
      .then(() => controller.flush())
      .catch(() => {});
    return () => {
      unwatch();
      controller.dispose();
    };
  }, [controller]);
  return {
    ...state,
    setAside: controller.unreadable ? controller.setAside : null,
    setValue: controller.setValue,
    flush: controller.flush,
    clearSubmitted: controller.clearSubmitted,
    discard: controller.discard,
    enqueue: controller.enqueue,
  };
}
