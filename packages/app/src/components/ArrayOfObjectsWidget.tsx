// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import {
  type Announcements,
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
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { FrontmatterValue } from '@inkeep/openknowledge-core/frontmatter/schema';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ChevronRight, GripVertical, Plus, Trash2 } from 'lucide-react';
import { type CSSProperties, useState } from 'react';
import { useFrontmatterBinding } from '@/components/FrontmatterBindingContext';
import { describeError } from '@/components/frontmatter-error-utils';
import { ObjectWidget } from '@/components/ObjectWidget';
import { usePropertyMoveAnnouncer } from '@/components/PropertyMoveAnnouncer';
import { Button } from '@/components/ui/base-button';
import {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';

type ObjectItem = { [key: string]: FrontmatterValue };

interface ItemIdentity {
  items: ReadonlyArray<ObjectItem>;
  ids: string[];
  next: number;
}

function placeByPrint(items: ReadonlyArray<ObjectItem>): Map<string, number | null> {
  const places = new Map<string, number | null>();
  items.forEach((item, index) => {
    const print = JSON.stringify(item);
    places.set(print, places.has(print) ? null : index);
  });
  return places;
}

function idByUniquePrint(identity: ItemIdentity): Map<string, string | null> {
  const ids = new Map<string, string | null>();
  identity.items.forEach((item, index) => {
    const print = JSON.stringify(item);
    ids.set(print, ids.has(print) ? null : identity.ids[index]);
  });
  return ids;
}

function idsFollowingContent(
  previous: ItemIdentity,
  items: ReadonlyArray<ObjectItem>,
): string[] | null {
  const oldIds = idByUniquePrint(previous);
  const ids: string[] = [];
  for (const item of items) {
    const id = oldIds.get(JSON.stringify(item));
    if (id == null) return null;
    ids.push(id);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

function identifyItems(
  previous: ItemIdentity | null,
  items: ReadonlyArray<ObjectItem>,
): ItemIdentity {
  if (previous && previous.ids.length === items.length) {
    const ids = idsFollowingContent(previous, items) ?? previous.ids;
    return { items, ids, next: previous.next };
  }
  const kept = new Map<number, string>();
  if (previous) {
    const oldIds = idByUniquePrint(previous);
    for (const [print, index] of placeByPrint(items)) {
      const id = oldIds.get(print);
      if (index !== null && id != null) kept.set(index, id);
    }
  }
  let next = previous?.next ?? 0;
  const ids = items.map((_, index) => {
    const id = kept.get(index);
    if (id !== undefined) return id;
    next += 1;
    return `item-${next}`;
  });
  return { items, ids, next };
}

interface ArrayOfObjectsWidgetProps {
  keyName: string;
  value: ReadonlyArray<ObjectItem>;
  path: ReadonlyArray<string | number>;
  depth?: number;
  readOnly?: boolean;
}

export function ArrayOfObjectsWidget({
  keyName,
  value,
  path,
  depth = 0,
  readOnly: viewOnly = false,
}: ArrayOfObjectsWidgetProps) {
  const { t } = useLingui();
  const binding = useFrontmatterBinding();
  const [open, setOpen] = useState(depth === 0);
  const [itemErrors, setItemErrors] = useState<Record<number, string>>({});
  const [addError, setAddError] = useState<string | null>(null);
  const [identity, setIdentity] = useState(() => identifyItems(null, value));
  const { announce, clear, announcer } = usePropertyMoveAnnouncer();
  let currentIdentity = identity;
  if (identity.items !== value) {
    currentIdentity = identifyItems(identity, value);
    setIdentity(currentIdentity);
  }
  const itemIds = currentIdentity.ids;

  const triggerLabel = open ? t`Collapse ${keyName}` : t`Expand ${keyName}`;
  const readOnly = viewOnly || binding === null;

  function pathOfItem(idx: number): ReadonlyArray<string | number> {
    return [...path, idx];
  }

  function clearItemError(idx: number) {
    setItemErrors((prev) => {
      if (!Object.hasOwn(prev, idx)) return prev;
      const next = { ...prev };
      delete next[idx];
      return next;
    });
  }

  function applyItemError(idx: number, message: string) {
    setItemErrors((prev) => ({ ...prev, [idx]: message }));
  }

  function removeItem(idx: number) {
    if (!binding) return;
    clearItemError(idx);
    const result =
      value.length <= 1
        ? binding.deletePath(path, { onlyShownItems: true })
        : binding.deletePath(pathOfItem(idx));
    if (result.ok) {
      setIdentity((current) => ({
        ...current,
        items: current.items.filter((_, at) => at !== idx),
        ids: current.ids.filter((_, at) => at !== idx),
      }));
      setItemErrors({});
      return;
    }
    const message = describeError(result.error, String(idx), t`Failed to delete item`);
    applyItemError(idx, message);
  }

  function addItem() {
    if (!binding) return;
    setAddError(null);
    const result = binding.patchPath(pathOfItem(value.length), {});
    if (result.ok) {
      setIdentity((current) => ({
        items: [...current.items, {}],
        ids: [...current.ids, `item-${current.next + 1}`],
        next: current.next + 1,
      }));
      return;
    }
    const message = describeError(result.error, String(value.length), t`Failed to add item`);
    setAddError(message);
  }

  function sortableItemId(idx: number): string {
    return `${path.join('.')}::item::${itemIds[idx] ?? idx}`;
  }

  function handleDragEnd(event: DragEndEvent): void {
    if (!binding) return;
    const activeId = String(event.active.id);
    const overId = event.over ? String(event.over.id) : null;
    if (!overId || activeId === overId) return;

    const ids = value.map((_, i) => sortableItemId(i));
    const oldIndex = ids.indexOf(activeId);
    const newIndex = ids.indexOf(overId);
    if (oldIndex < 0 || newIndex < 0) return;

    const want = value.map((_, i) => i);
    const [moved] = want.splice(oldIndex, 1);
    if (moved === undefined) return;
    want.splice(newIndex, 0, moved);

    const result = binding.reorderSeqPath(path, want);
    if (result.ok) {
      setIdentity((current) => ({
        ...current,
        items: arrayMove([...current.items], oldIndex, newIndex),
        ids: arrayMove(current.ids, oldIndex, newIndex),
      }));
      setItemErrors({});
      const moved = { label: t`Item ${oldIndex + 1}`, position: newIndex + 1 };
      announce(t`Moved ${moved.label} to position ${moved.position} of ${value.length}`);
      return;
    }
    const message = describeError(result.error, String(oldIndex), t`Failed to reorder`);
    if (itemErrors[oldIndex] === message) announce(message);
    applyItemError(oldIndex, message);
  }

  function dragItem(id: string | number) {
    const index = value.findIndex((_, i) => sortableItemId(i) === String(id));
    if (index < 0) return null;
    return { label: t`Item ${index + 1}`, list: keyName, position: index + 1 };
  }

  const announcements: Announcements = {
    onDragStart: ({ active }) => {
      const item = dragItem(active.id);
      return item ? t`Picked up ${item.label} from ${item.list}.` : undefined;
    },
    onDragOver: ({ active, over }) => {
      const item = dragItem(active.id);
      const target = over ? dragItem(over.id) : null;
      if (!item || !target) return undefined;
      const destination = target.label;
      return t`${item.label} is over ${destination}.`;
    },
    onDragEnd: ({ active, over }) => {
      const item = dragItem(active.id);
      const target = over ? dragItem(over.id) : null;
      if (!item || (target && target.position !== item.position)) return undefined;
      return t`${item.label} was not moved.`;
    },
    onDragCancel: ({ active }) => {
      const item = dragItem(active.id);
      return item ? t`Cancelled moving ${item.label}.` : undefined;
    },
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  return (
    <div
      data-testid="array-of-objects-widget"
      data-key={keyName}
      data-depth={depth}
      data-read-only={readOnly || undefined}
      className="w-full min-w-0"
    >
      {announcer}
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) clear();
        }}
      >
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="array-of-objects-widget-trigger"
              data-key={keyName}
              data-state-open={open ? 'true' : 'false'}
              aria-label={triggerLabel}
              className="h-7 w-full justify-start gap-1 px-2 font-normal hover:bg-muted data-panel-open:bg-muted data-panel-open:text-foreground"
            />
          }
        >
          <ChevronRight
            data-expanded={open}
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out data-[expanded=true]:rotate-90"
          />
          <span className="truncate text-xs text-muted-foreground">
            {value.length === 0 ? (
              <Trans>empty</Trans>
            ) : (
              <Plural value={value.length} one="# item" other="# items" />
            )}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className={COLLAPSIBLE_CONTENT_MOTION}>
          <div
            data-testid="array-of-objects-widget-children"
            data-key={keyName}
            className="mt-0.5 ml-2 border-l border-border/60 pl-2"
          >
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
              accessibility={{ announcements }}
            >
              <SortableContext
                items={value.map((_, i) => sortableItemId(i))}
                strategy={verticalListSortingStrategy}
              >
                {value.map((item, idx) => (
                  <ArrayItemRow
                    key={itemIds[idx] ?? idx}
                    sortableId={readOnly ? undefined : sortableItemId(idx)}
                    arrayKey={keyName}
                    index={idx}
                    value={item}
                    path={pathOfItem(idx)}
                    error={itemErrors[idx] ?? null}
                    viewOnly={viewOnly}
                    onRemove={readOnly ? undefined : () => removeItem(idx)}
                  />
                ))}
              </SortableContext>
            </DndContext>
            {readOnly ? null : (
              <div className="mt-1 flex items-center gap-1">
                <span aria-hidden className="h-7 w-4 shrink-0" />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="array-of-objects-widget-add-trigger"
                  data-key={keyName}
                  onClick={addItem}
                  aria-label={t`Add item to ${keyName}`}
                  className="flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium hover:bg-muted/50 hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                  <span>
                    <Trans>Add item</Trans>
                  </span>
                </Button>
                {addError ? (
                  <span
                    role="alert"
                    data-testid="array-of-objects-add-error"
                    data-key={keyName}
                    className="text-[10px] text-destructive"
                  >
                    {addError}
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

interface ArrayItemRowProps {
  sortableId: string | undefined;
  arrayKey: string;
  index: number;
  value: ObjectItem;
  path: ReadonlyArray<string | number>;
  error: string | null;
  viewOnly: boolean;
  onRemove: (() => void) | undefined;
}

function ArrayItemRow({
  sortableId,
  arrayKey,
  index,
  value,
  path,
  error,
  viewOnly,
  onRemove,
}: ArrayItemRowProps) {
  if (sortableId) {
    return (
      <SortableItemShell
        sortableId={sortableId}
        arrayKey={arrayKey}
        index={index}
        value={value}
        path={path}
        error={error}
        viewOnly={viewOnly}
        onRemove={onRemove}
      />
    );
  }
  return (
    <StaticItemShell
      arrayKey={arrayKey}
      index={index}
      value={value}
      path={path}
      error={error}
      viewOnly={viewOnly}
      onRemove={onRemove}
    />
  );
}

function SortableItemShell({
  sortableId,
  arrayKey,
  index,
  value,
  path,
  error,
  viewOnly,
  onRemove,
}: ArrayItemRowProps & { sortableId: string }) {
  const { t } = useLingui();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
  });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
    zIndex: isDragging ? 1 : undefined,
  };
  const dragHandle = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-testid="array-item-drag-handle"
      data-key={arrayKey}
      data-index={index}
      aria-label={t`Drag item ${index + 1} to reorder`}
      {...attributes}
      {...listeners}
      className="h-7 w-4 shrink-0 cursor-grab touch-none px-0 text-muted-foreground/0 hover:text-foreground focus-visible:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing group-hover:text-muted-foreground/60"
    >
      <GripVertical className="size-3.5" />
    </Button>
  );
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="group mt-1 rounded border border-border/40 p-1"
      data-testid="array-item"
      data-key={arrayKey}
      data-index={index}
      data-dragging={isDragging || undefined}
      data-error={error ?? undefined}
    >
      <ArrayItemBody
        dragHandle={dragHandle}
        arrayKey={arrayKey}
        index={index}
        value={value}
        path={path}
        error={error}
        viewOnly={viewOnly}
        onRemove={onRemove}
      />
    </div>
  );
}

function StaticItemShell({
  arrayKey,
  index,
  value,
  path,
  error,
  viewOnly,
  onRemove,
}: Omit<ArrayItemRowProps, 'sortableId'>) {
  return (
    <div
      className="group mt-1 rounded border border-border/40 p-1"
      data-testid="array-item"
      data-key={arrayKey}
      data-index={index}
      data-error={error ?? undefined}
    >
      <ArrayItemBody
        dragHandle={null}
        arrayKey={arrayKey}
        index={index}
        value={value}
        path={path}
        error={error}
        viewOnly={viewOnly}
        onRemove={onRemove}
      />
    </div>
  );
}

function ArrayItemBody({
  dragHandle,
  arrayKey,
  index,
  value,
  path,
  error,
  viewOnly,
  onRemove,
}: {
  dragHandle: React.ReactNode;
  arrayKey: string;
  index: number;
  value: ObjectItem;
  path: ReadonlyArray<string | number>;
  error: string | null;
  viewOnly: boolean;
  onRemove: (() => void) | undefined;
}) {
  const { t } = useLingui();
  const indexLabel = t`Item ${index + 1}`;
  return (
    <>
      <div className="flex items-center gap-1">
        {dragHandle}
        <span
          data-testid="array-item-label"
          data-key={arrayKey}
          data-index={index}
          className="flex-1 truncate text-xs font-medium text-muted-foreground"
        >
          {indexLabel}
        </span>
        {onRemove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="array-item-remove"
            data-key={arrayKey}
            data-index={index}
            aria-label={t`Remove item ${index + 1}`}
            onClick={onRemove}
            className="shrink-0 rounded text-muted-foreground/0 hover:bg-muted hover:text-foreground focus-visible:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:text-muted-foreground"
          >
            <Trash2 className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <div className="mt-0.5">
        <ObjectWidget
          keyName={`${arrayKey}[${index}]`}
          value={value}
          path={path}
          depth={0}
          readOnly={viewOnly}
        />
      </div>
      {error ? (
        <div
          role="alert"
          data-testid="array-item-error"
          data-key={arrayKey}
          data-index={index}
          className="pl-2 text-[10px] text-destructive"
        >
          {error}
        </div>
      ) : null}
    </>
  );
}
