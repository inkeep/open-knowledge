import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  bindFrontmatterDoc,
  detectFmRegion,
  type FrontmatterBinding,
  type FrontmatterSnapshot,
  readFrontmatterSnapshot,
} from '@inkeep/openknowledge-core/bridge';
import { unwrapFrontmatterFences } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { fieldErrorsFromError } from '@inkeep/openknowledge-core/frontmatter/errors';
import {
  type FrontmatterPatch,
  type FrontmatterType,
  type FrontmatterValue,
  frontmatterValuesEqual,
  inferType,
  isFrontmatterValueEmpty,
} from '@inkeep/openknowledge-core/frontmatter/schema';
import { Trans, useLingui } from '@lingui/react/macro';
import { AlertTriangle, Plus } from 'lucide-react';
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react';
import { CommentedDocProvider } from '@/comments/CommentedDocContext';
import { useCommentDocumentId } from '@/comments/document-id';
import { PropertyCommentButton } from '@/comments/PropertyCommentButton';
import { EntityName } from '@/components/entity-name';
import { FrontmatterBindingProvider } from '@/components/FrontmatterBindingContext';
import {
  type AddDraft,
  AddPropertyRow,
  FrontmatterRow,
  type RenameDraft,
  withDraftValue,
} from '@/components/FrontmatterRow';
import {
  describeError,
  describeWriteError,
  heldForEditsNotice,
  keepsUnsavedInput,
} from '@/components/frontmatter-error-utils';
import { writeHeldFrontmatter } from '@/components/held-frontmatter-writes';
import { useProperties } from '@/components/PropertyContext';
import { PropertyDisclosure } from '@/components/PropertyDisclosure';
import { usePropertyMoveAnnouncer } from '@/components/PropertyMoveAnnouncer';
import { type CommitOutcome, coerceValue, defaultValueForType } from '@/components/PropertyWidgets';
import type { PageCoverScope } from '@/components/pending-page-covers';
import { usePropertiesCollapsed } from '@/components/properties-collapsed-store';
import { Button } from '@/components/ui/base-button';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import {
  canEditDocument,
  hasDocumentEditAccess,
  useDocumentAccess,
} from '@/editor/document-access';
import { withPreviewTabPromotion } from '@/editor/preview-tab-promotion';
import type { HeldWriteAttempt } from '@/editor/provider-pool';
import { usePublishFrontmatterSelection } from '@/hooks/use-selection-context';
import { toast } from '@/lib/toast';

interface StagedDraft extends AddDraft {
  id: string;
  heldForEdits: boolean;
}

interface PropertyPanelProps {
  provider: HocuspocusProvider;
  reservedKeys?: readonly string[];
  identitySlot?: ReactNode;
}

function rowIdsOf(keys: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return keys.map((key) => {
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return `${key} ${occurrence}`;
  });
}

function readInitialSnapshot(provider: PropertyPanelProps['provider']): FrontmatterSnapshot {
  return readFrontmatterSnapshot(provider.document.getText('source').toString());
}

export function PropertyPanel({ provider, reservedKeys, identitySlot }: PropertyPanelProps) {
  const { t } = useLingui();
  const { announce, clear, announcer } = usePropertyMoveAnnouncer();
  const readOnly = !useDocumentAccess(provider).canEdit;
  const reserved = new Set(reservedKeys ?? []);
  const [binding, setBinding] = useState<FrontmatterBinding | null>(null);
  const [snapshot, setSnapshot] = useState<FrontmatterSnapshot>(() =>
    readInitialSnapshot(provider),
  );

  const providerPool = useOptionalDocumentContext()?.providerPool ?? null;

  const map = snapshot.map;
  const orderedKeys = snapshot.keys;
  const parseError = snapshot.parseError;

  const [collapsed, setCollapsed] = usePropertiesCollapsed();
  const [overrides, setOverrides] = useState<Record<string, FrontmatterType>>({});
  const [adding, setAdding] = useState<StagedDraft[]>([]);
  const [focusRowId, setFocusRowId] = useState<string | null>(null);
  const blankDraftSeq = useRef(0);
  const [renaming, setRenaming] = useState<RenameDraft | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [propertiesHeldForEdits, setPropertiesHeldForEdits] = useState<
    Record<string, FrontmatterValue>
  >({});
  const [resetCounters, setResetCounters] = useState<Record<string, number>>({});
  const documentPath = provider.configuration.name ?? '';
  const coverScope: PageCoverScope | undefined =
    documentPath === ''
      ? undefined
      : { documentPath, readValue: (key) => readInitialSnapshot(provider).map[key] };
  const commentDocId = useCommentDocumentId(provider);

  const panelRef = useRef<HTMLDivElement>(null);
  usePublishFrontmatterSelection(panelRef, documentPath);

  function commitPatch(patch: FrontmatterPatch): PatchResult {
    if (!binding) {
      return { kind: 'rejected', error: t`Connecting` };
    }
    const result = binding.patch(patch);
    if (result.ok) return { kind: 'applied' };
    if (result.error.code === 'NOT_SYNCED') {
      return { kind: 'held' };
    }
    if (result.error.code === 'WRITE_ERROR') {
      console.warn('[PropertyPanel] binding write error:', result.error.detail);
      return {
        kind: 'rejected',
        error: describeWriteError(result.error),
        keepInput: keepsUnsavedInput(result.error),
      };
    }
    const fieldErrors = fieldErrorsFromError(result.error);
    const firstIssue = result.error.issues[0]?.message ?? t`Invalid patch payload`;
    return {
      kind: 'rejected',
      error: firstIssue,
      fieldErrors: Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined,
    };
  }

  function clearError(key: string) {
    setErrors((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function setErrorForKeys(result: PatchResult, keys: readonly string[]) {
    if (result.kind !== 'rejected') return;
    const generic = result.error ?? t`Failed to update property`;
    const fieldErrors = result.fieldErrors ?? {};
    setErrors((prev) => {
      const next = { ...prev };
      for (const key of keys) {
        next[key] = fieldErrors[key] ?? generic;
      }
      return next;
    });
    if (result.keepInput) return;
    setResetCounters((prev) => {
      const next = { ...prev };
      for (const key of keys) {
        next[key] = (next[key] ?? 0) + 1;
      }
      return next;
    });
  }

  function commitProperty(key: string, value: FrontmatterValue): CommitOutcome {
    clearError(key);
    const result = commitPatch({ [key]: value });
    setErrorForKeys(result, [key]);
    setPropertiesHeldForEdits((prev) => {
      if (result.kind === 'held') return { ...prev, [key]: value };
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    return result.kind === 'rejected' ? 'refused' : undefined;
  }

  function removeProperty(key: string) {
    clearError(key);
    const result = commitPatch({ [key]: null });
    setErrorForKeys(result, [key]);
  }

  function renameProperty(oldKey: string, newKey: string): RenameResult {
    if (!binding) return { kind: 'rejected', error: t`Connecting` };
    if (oldKey === newKey) return { kind: 'applied' };
    const result = binding.rename(oldKey, newKey);
    if (result.ok) return { kind: 'applied' };
    if (result.error.code === 'WRITE_ERROR') {
      return { kind: 'rejected', error: describeWriteError(result.error) };
    }
    if (result.error.code !== 'SCHEMA_INVALID') {
      return { kind: 'rejected', error: result.error.detail };
    }
    const fieldErrors = fieldErrorsFromError(result.error);
    const firstIssue = result.error.issues[0]?.message ?? t`Failed to rename`;
    return {
      kind: 'rejected',
      error: firstIssue,
      fieldErrors: Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined,
    };
  }

  const orderedRowIds = rowIdsOf(orderedKeys);
  const shownSlots = orderedKeys.flatMap((key, slot) => (reserved.has(key) ? [] : [slot]));
  const shownPlaceOf = new Map(shownSlots.map((slot, place) => [orderedRowIds[slot], place]));

  function planMove(
    rowId: string,
    targetRowId: string,
  ): { from: number; to: number; key: string } | null {
    const from = shownPlaceOf.get(rowId);
    const to = shownPlaceOf.get(targetRowId);
    if (from === undefined || to === undefined || from === to) return null;
    const key = orderedKeys[shownSlots[from]];
    const passedSlots = from < to ? shownSlots.slice(from + 1, to + 1) : shownSlots.slice(to, from);
    if (passedSlots.some((slot) => orderedKeys[slot] === key)) return null;
    return { from, to, key };
  }

  function moveRow(rowId: string, targetRowId: string): void {
    const move = planMove(rowId, targetRowId);
    if (!binding || move === null) return;
    const { from, to, key: moved } = move;
    const shownOrder = arrayMove(shownSlots, from, to);
    const next = orderedKeys.slice();
    shownSlots.forEach((slot, place) => {
      next[slot] = orderedKeys[shownOrder[place]];
    });
    const result = binding.reorder(next);
    if (result.ok) {
      clearError(moved);
      clear();
      return;
    }
    console.warn('[PropertyPanel] reorder failed:', result.error);
    const message = describeError(result.error, moved, t`Failed to reorder`);
    if (errors[moved] === message) announce(message);
    setErrors((prev) => ({ ...prev, [moved]: message }));
  }

  const dragStart = useRef<{ keys: readonly string[]; propertyBlock: string } | null>(null);

  function livePropertyBlock(): string {
    return unwrapFrontmatterFences(
      detectFmRegion(provider.document.getText('source').toString()).fenced,
    );
  }

  function handleDragStart(): void {
    dragStart.current = { keys: orderedKeys, propertyBlock: livePropertyBlock() };
  }

  function dropMustCancel({ active, over }: DragEndEvent): boolean {
    const start = dragStart.current;
    if (start === null) return false;
    const sameKeys =
      start.keys.length === orderedKeys.length &&
      start.keys.every((key, slot) => key === orderedKeys[slot]);
    if (!sameKeys) return true;
    if (over === null || active.id === over.id) return false;
    const move = planMove(String(active.id), String(over.id));
    if (move === null) return true;
    const repeated = orderedKeys.filter((key) => key === move.key).length > 1;
    return repeated && livePropertyBlock() !== start.propertyBlock;
  }

  function moveHandler(rowId: string, targetRowId: string | undefined): (() => void) | undefined {
    if (targetRowId === undefined || planMove(rowId, targetRowId) === null) return undefined;
    return () => moveRow(rowId, targetRowId);
  }

  function handleDragEnd(event: DragEndEvent): void {
    if (event.over) moveRow(String(event.active.id), String(event.over.id));
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function setType(key: string, nextType: FrontmatterType) {
    const current = map[key];
    if (current === undefined) return;
    const coerced = coerceValue(current, nextType);
    const changes = !Object.hasOwn(map, key) || !frontmatterValuesEqual(current, coerced);
    if (changes && commitProperty(key, coerced) === 'refused') return;
    setOverrides((prev) => ({ ...prev, [key]: nextType }));
  }

  function blankDraft(): StagedDraft {
    blankDraftSeq.current += 1;
    return {
      id: `blank-${blankDraftSeq.current}`,
      name: '',
      type: 'text',
      value: '',
      error: null,
      heldForEdits: false,
    };
  }

  function openDrafts(drafts: StagedDraft[]) {
    setAdding((prev) => [...prev.filter((draft) => draft.heldForEdits), ...drafts]);
    setFocusRowId(drafts[0]?.id ?? null);
    setCollapsed(false);
  }

  function beginAddBlank() {
    openDrafts([blankDraft()]);
  }

  const { addPropertySignal, clearAddProperty } = useProperties();
  const addSignal = addPropertySignal.get(documentPath) ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `beginAddBlank` closes over live render state and is a new function every render — depending on it would re-stage the rows continuously, discarding whatever the user had typed. The counter is the signal; the effect must fire on it alone.
  useEffect(() => {
    if (addSignal > 0 && !readOnly) beginAddBlank();
  }, [addSignal]);
  useEffect(() => {
    return () => clearAddProperty(documentPath);
  }, [documentPath, clearAddProperty]);

  function updateDraft(id: string, patch: (draft: StagedDraft) => StagedDraft) {
    setAdding((prev) => prev.map((draft) => (draft.id === id ? patch(draft) : draft)));
  }

  function changeAddType(id: string, nextType: FrontmatterType) {
    updateDraft(id, (draft) => ({
      ...draft,
      type: nextType,
      value: defaultValueForType(nextType),
      error: null,
      heldForEdits: false,
    }));
  }

  function changeAddValue(id: string, value: FrontmatterValue | null) {
    updateDraft(id, (draft) =>
      draft.heldForEdits && !frontmatterValuesEqual(draft.value, value)
        ? { ...withDraftValue(draft, value), error: null, heldForEdits: false }
        : withDraftValue(draft, value),
    );
  }

  function changeAddName(id: string, name: string) {
    updateDraft(id, (draft) => ({ ...draft, name, error: null, heldForEdits: false }));
  }

  function commitAdd(id: string, valueOverride?: FrontmatterValue | null) {
    const draft = adding.find((entry) => entry.id === id);
    if (!draft) return;
    const value = valueOverride === undefined ? draft.value : valueOverride;
    const fail = (error: string, errorField?: 'value') =>
      updateDraft(id, (prev) => ({ ...prev, value, error, errorField, heldForEdits: false }));
    const trimmed = draft.name.trim();
    if (!trimmed) {
      fail(t`Name is required`);
      return;
    }
    if (value === null || isFrontmatterValueEmpty(value)) {
      fail(t`Value is required`, 'value');
      return;
    }
    if (trimmed === 'frontmatter') {
      fail(t`"frontmatter" is a reserved property name`);
      return;
    }
    if (Object.hasOwn(binding?.current().map ?? map, trimmed)) {
      fail(t`Property "${trimmed}" already exists`);
      return;
    }
    const result = commitPatch({ [trimmed]: value });
    switch (result.kind) {
      case 'applied':
        setAdding((prev) => prev.filter((entry) => entry.id !== id));
        return;
      case 'held':
        updateDraft(id, (prev) => ({ ...prev, value, error: null, heldForEdits: true }));
        return;
      case 'rejected':
        fail(result.fieldErrors?.[trimmed] ?? result.error ?? t`Failed to add property`);
        return;
      default:
        assertNeverPatchResult(result);
    }
  }

  const namesHeldForEdits = [
    ...Object.keys(propertiesHeldForEdits),
    ...adding.filter((draft) => draft.heldForEdits).map((draft) => draft.name.trim()),
  ];
  const holdsWritesForEdits = namesHeldForEdits.length > 0;
  const [heldWriteOwner] = useState(() => ({}));
  const pageName = <EntityName>{documentPath}</EntityName>;

  const writeHeldForEdits = useEffectEvent((heldProvider: HocuspocusProvider): HeldWriteAttempt => {
    if (!canEditDocument(heldProvider)) {
      if (hasDocumentEditAccess(heldProvider)) return 'still-held';
      for (const name of namesHeldForEdits) {
        const propertyName = <EntityName>{name}</EntityName>;
        toast.show({
          title: (
            <Trans>
              Couldn't add property {propertyName} to {pageName}. You can view this page but not
              change it.
            </Trans>
          ),
          tone: 'error',
        });
      }
      setPropertiesHeldForEdits({});
      setAdding((prev) =>
        prev.map((draft) => (draft.heldForEdits ? { ...draft, heldForEdits: false } : draft)),
      );
      return 'taken';
    }
    const heldDrafts = adding.filter(
      (draft): draft is StagedDraft & { value: FrontmatterValue } =>
        draft.heldForEdits && draft.value !== null,
    );
    const outcome = writeHeldFrontmatter(heldProvider, {
      properties: propertiesHeldForEdits,
      drafts: heldDrafts.map((draft) => ({ name: draft.name.trim(), value: draft.value })),
    });
    const heldKeys = Object.keys(propertiesHeldForEdits);
    setPropertiesHeldForEdits({});
    if (!outcome.ok) {
      const failure = (key: string) => describeError(outcome.error, key, t`Failed to add property`);
      setErrors((prev) => {
        const next = { ...prev };
        for (const key of heldKeys) next[key] = failure(key);
        return next;
      });
      setAdding((prev) =>
        prev.map((draft) =>
          draft.heldForEdits
            ? { ...draft, heldForEdits: false, error: failure(draft.name.trim()) }
            : draft,
        ),
      );
      return 'taken';
    }
    setAdding((prev) =>
      prev.flatMap((draft) => {
        if (!draft.heldForEdits) return [draft];
        const trimmed = draft.name.trim();
        if (!outcome.namesTaken.includes(trimmed)) return [];
        return [{ ...draft, heldForEdits: false, error: t`Property "${trimmed}" already exists` }];
      }),
    );
    return 'taken';
  });

  const dropHeldForPageClose = useEffectEvent(() => {
    setPropertiesHeldForEdits({});
    setAdding((prev) =>
      prev.map((draft) => (draft.heldForEdits ? { ...draft, heldForEdits: false } : draft)),
    );
    for (const name of namesHeldForEdits) {
      const propertyName = <EntityName>{name}</EntityName>;
      toast.show({
        title: (
          <Trans>
            Couldn't add property {propertyName} to {pageName}. It was waiting for your latest edits
            to reach the brain.
          </Trans>
        ),
        tone: 'error',
      });
    }
  });

  const stillHoldsWritesForEdits = useEffectEvent(() => holdsWritesForEdits);

  useEffect(() => {
    if (providerPool === null || !holdsWritesForEdits || readOnly) return;
    providerPool.holdWriteUntilServerHoldsLocalEdits(provider, heldWriteOwner, {
      write: (heldProvider) => writeHeldForEdits(heldProvider),
      pageClosed: () => dropHeldForPageClose(),
    });
    return () => {
      if (!stillHoldsWritesForEdits()) providerPool.releaseHeldWrite(provider, heldWriteOwner);
    };
  }, [provider, providerPool, holdsWritesForEdits, readOnly, heldWriteOwner]);

  useEffect(() => {
    const next = withPreviewTabPromotion(
      bindFrontmatterDoc(provider, {
        localEditsAwaitServer: () => providerPool?.localEditsAwaitServer(provider) === true,
      }),
      provider.configuration.name ?? '',
    );
    setBinding(next);
    setSnapshot(next.current());
    const unsub = next.subscribe((s) => {
      setSnapshot(s);
    });
    return () => {
      unsub();
      next.dispose();
      setBinding((prev) => (prev === next ? null : prev));
    };
  }, [provider, providerPool]);

  function cancelAdd(id: string) {
    setAdding((prev) => prev.filter((entry) => entry.id !== id));
  }

  function beginRename(key: string) {
    setRenaming({ key, draft: key, error: null });
  }

  function changeRenameDraft(draft: string) {
    setRenaming((prev) => (prev ? { ...prev, draft, error: null } : prev));
  }

  function cancelRename() {
    setRenaming(null);
  }

  function commitRename() {
    if (!renaming) return;
    const trimmed = renaming.draft.trim();
    if (!trimmed) {
      setRenaming(null);
      return;
    }
    if (trimmed === renaming.key) {
      setRenaming(null);
      return;
    }
    if (trimmed === 'frontmatter') {
      setRenaming({ ...renaming, error: t`"frontmatter" is a reserved property name` });
      return;
    }
    if (Object.hasOwn(map, trimmed)) {
      setRenaming({ ...renaming, error: t`Property "${trimmed}" already exists` });
      return;
    }
    const result = renameProperty(renaming.key, trimmed);
    if (result.kind === 'applied') {
      setOverrides((prev) => {
        if (!Object.hasOwn(prev, renaming.key)) return prev;
        const next = { ...prev };
        next[trimmed] = next[renaming.key];
        delete next[renaming.key];
        return next;
      });
      clearError(renaming.key);
      setRenaming(null);
      return;
    }
    const fieldError = result.fieldErrors?.[trimmed] ?? result.fieldErrors?.[renaming.key];
    const message = fieldError ?? result.error ?? t`Failed to rename property`;
    setRenaming({ ...renaming, error: message });
  }

  const renderKeys = (orderedKeys.length > 0 ? orderedKeys : Object.keys(map)).filter(
    (k) => !reserved.has(k),
  );

  const rowIds = rowIdsOf(renderKeys);

  const dupCount = new Map<string, number>();
  for (const k of renderKeys) dupCount.set(k, (dupCount.get(k) ?? 0) + 1);

  if (
    renderKeys.length === 0 &&
    adding.length === 0 &&
    !holdsWritesForEdits &&
    (!parseError || readOnly) &&
    !identitySlot
  ) {
    return null;
  }

  const PROP_CONTENT_SHIFT =
    '[--prop-drag-gutter:1.375rem] max-sm:pointer-coarse:[--prop-drag-gutter:1rem] -ml-(--prop-drag-gutter)';
  const PROP_GUTTER_COMPENSATE = 'ml-(--prop-drag-gutter)';

  return (
    <FrontmatterBindingProvider binding={binding} documentPath={documentPath}>
      <CommentedDocProvider
        documentPath={documentPath === '' ? null : documentPath}
        docId={commentDocId}
      >
        <PropertyDisclosure
          ref={panelRef}
          title={<Trans>Properties</Trans>}
          count={renderKeys.length}
          testId="property-panel"
          className="pt-4 max-sm:pointer-coarse:pt-1"
          contentClassName={PROP_CONTENT_SHIFT}
          open={!collapsed}
          onOpenChange={(open) => setCollapsed(!open)}
        >
          {parseError && !readOnly ? (
            <div
              role="alert"
              data-testid="property-panel-yaml-error"
              className={`mb-1 ${PROP_GUTTER_COMPENSATE} flex items-start gap-1.5 rounded border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive`}
            >
              <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
              <div>
                <Trans>
                  The properties block at the top of this doc has a formatting error. Switch to
                  source mode to fix it.
                </Trans>
                <span className="block text-[10px] opacity-80">{parseError}</span>
              </div>
            </div>
          ) : null}
          {identitySlot}
          {announcer}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={handleDragStart}
            cancelDrop={dropMustCancel}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
              {renderKeys.map((key, idx) => {
                const value = map[key];
                if (value === undefined) return null;
                const declared = overrides[key] ?? inferType(value);
                const renameState = renaming?.key === key ? renaming : null;
                const isDuplicate = (dupCount.get(key) ?? 0) > 1;
                const id = rowIds[idx];
                return (
                  <FrontmatterRow
                    key={id}
                    sortableId={readOnly ? undefined : id}
                    onMoveUp={moveHandler(id, rowIds[idx - 1])}
                    onMoveDown={moveHandler(id, rowIds[idx + 1])}
                    keyName={key}
                    value={value}
                    declared={declared}
                    error={errors[key] ?? null}
                    resetCounter={resetCounters[key] ?? 0}
                    isDuplicate={isDuplicate}
                    readOnly={readOnly}
                    coverScope={coverScope}
                    rename={
                      readOnly
                        ? undefined
                        : {
                            state: renameState,
                            onBegin: () => beginRename(key),
                            onChangeDraft: changeRenameDraft,
                            onCommit: commitRename,
                            onCancel: cancelRename,
                          }
                    }
                    onCommit={(v) => commitProperty(key, v)}
                    onChangeType={(t) => setType(key, t)}
                    onRemove={readOnly ? undefined : () => removeProperty(key)}
                    actionSlot={<PropertyCommentButton propertyKey={key} />}
                  />
                );
              })}
            </SortableContext>
          </DndContext>
          {readOnly ? null : !reserved.has('tags') && !Object.hasOwn(map, 'tags') ? (
            <FrontmatterRow
              key="virtual-tags"
              keyName="tags"
              value={propertiesHeldForEdits.tags ?? []}
              declared="list"
              error={errors.tags ?? null}
              notice={Object.hasOwn(propertiesHeldForEdits, 'tags') ? heldForEditsNotice() : null}
              resetCounter={resetCounters.tags ?? 0}
              isPlaceholder
              onCommit={(v) => commitProperty('tags', v)}
              onChangeType={() => {}}
            />
          ) : null}
          {readOnly ? null : adding.length > 0 ? (
            <div className={PROP_GUTTER_COMPENSATE}>
              {adding.map((draft) => (
                <AddPropertyRow
                  key={draft.id}
                  rowId={draft.id}
                  draft={draft}
                  autoFocus={draft.id === focusRowId ? 'name' : 'none'}
                  notice={draft.heldForEdits ? heldForEditsNotice() : null}
                  onChangeName={(name) => changeAddName(draft.id, name)}
                  onChangeType={(type) => changeAddType(draft.id, type)}
                  onChangeValue={(value) => changeAddValue(draft.id, value)}
                  onCommit={(valueOverride) => commitAdd(draft.id, valueOverride)}
                  onCancel={() => cancelAdd(draft.id)}
                />
              ))}
            </div>
          ) : (
            <div className="mt-1 flex items-center gap-1">
              <span aria-hidden className="h-7 w-4 shrink-0" />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="add-property-trigger"
                onClick={beginAddBlank}
                aria-label={t`Add property`}
                className="flex items-center gap-1.5 rounded px-2 py-1 font-medium text-sm hover:bg-muted/50 hover:text-foreground"
              >
                <Plus className="size-3.5" />
                <span>
                  <Trans>Add</Trans>
                </span>
              </Button>
            </div>
          )}
        </PropertyDisclosure>
      </CommentedDocProvider>
    </FrontmatterBindingProvider>
  );
}

interface RejectedPatch {
  readonly kind: 'rejected';
  readonly error?: string;
  readonly fieldErrors?: Record<string, string>;
  readonly keepInput?: boolean;
}

type RenameResult = { readonly kind: 'applied' } | RejectedPatch;

type PatchResult = RenameResult | { readonly kind: 'held' };

function assertNeverPatchResult(result: never): never {
  throw new Error(`Unhandled patch result: ${JSON.stringify(result)}`);
}
