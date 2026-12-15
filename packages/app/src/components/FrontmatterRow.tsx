import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  type FrontmatterType,
  type FrontmatterValue,
  isFrontmatterValueEmpty,
} from '@inkeep/openknowledge-core/frontmatter/schema';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { AlertTriangle, ArrowDown, ArrowUp, GripVertical, Trash2, X } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { AddPropertyNameField } from '@/components/AddPropertyNameField';
import { ArrayOfObjectsWidget } from '@/components/ArrayOfObjectsWidget';
import { ObjectWidget } from '@/components/ObjectWidget';
import { PageCoverWidget, PageIconWidget } from '@/components/PageHeaderWidgets';
import {
  BooleanWidget,
  type CommitHandler,
  ComplexValueWidget,
  DateWidget,
  isArrayOfObjectsValue,
  isComplexValue,
  isPlainObjectValue,
  ListWidget,
  NumberWidget,
  TextWidget,
  TYPE_ICON,
  TypeIconButton,
} from '@/components/PropertyWidgets';
import type { PageCoverScope } from '@/components/pending-page-covers';
import {
  PROPERTY_LABEL_WIDTH_CLASS,
  PROPERTY_ROW_LINE_CLASS,
  PROPERTY_VALUE_INSET_CLASS,
  PROPERTY_VALUE_WRAP_CLASS,
} from '@/components/property-row-layout';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/base-dropdown-menu';
import { Input } from '@/components/ui/input';

export interface AddDraft {
  name: string;
  type: FrontmatterType;
  value: FrontmatterValue | null;
  error: string | null;
  errorField?: 'name' | 'value';
}

const ADD_ROW_PATH: ReadonlyArray<string | number> = ['__add__'] as const;

type DraftValueFields = 'value' | 'error' | 'errorField';

export function withDraftValue<T extends AddDraft>(
  draft: T,
  value: FrontmatterValue | null,
): Omit<T, DraftValueFields> & Pick<AddDraft, DraftValueFields> {
  const filled = value !== null && !isFrontmatterValueEmpty(value);
  if (draft.errorField === 'value' && filled) {
    return { ...draft, value, error: null, errorField: undefined };
  }
  return { ...draft, value };
}

export interface RenameDraft {
  key: string;
  draft: string;
  error: string | null;
}

interface FrontmatterRowRenameApi {
  state: RenameDraft | null;
  onBegin: () => void;
  onChangeDraft: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}

interface FrontmatterRowProps {
  keyName: string;
  value: FrontmatterValue;
  declared: FrontmatterType;
  error?: string | null;
  notice?: string | null;
  resetCounter?: number;
  sortableId?: string;
  rename?: FrontmatterRowRenameApi;
  isDuplicate?: boolean;
  badge?: ReactNode;
  isPlaceholder?: boolean;
  path?: ReadonlyArray<string | number>;
  coverScope?: PageCoverScope;
  onCommit: CommitHandler<FrontmatterValue>;
  onChangeType: (next: FrontmatterType) => void;
  onRemove?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  actionSlot?: ReactNode;
  readOnly?: boolean;
}

export function FrontmatterRow({
  keyName,
  value,
  declared,
  error,
  notice,
  resetCounter = 0,
  sortableId,
  rename,
  isDuplicate = false,
  badge,
  isPlaceholder = false,
  path,
  coverScope,
  onCommit,
  onChangeType,
  onRemove,
  onMoveUp,
  onMoveDown,
  actionSlot,
  readOnly = false,
}: FrontmatterRowProps) {
  const { t } = useLingui();
  const isComplex = isComplexValue(value);
  const rowPath: ReadonlyArray<string | number> = path ?? [keyName];
  return (
    <SortableShell
      sortableId={sortableId}
      keyName={keyName}
      declared={declared}
      error={error}
      isDuplicate={isDuplicate}
      readOnly={readOnly}
      reservesHandleSpace={isPlaceholder || readOnly}
      isComplex={isComplex}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {(dragHandle) => (
        <>
          <div className={PROPERTY_ROW_LINE_CLASS}>
            {dragHandle}
            <div className="flex items-center gap-1" data-testid="property-row-identity">
              {isPlaceholder ? (
                <PlaceholderIdentity keyName={keyName} type={declared} />
              ) : (
                <>
                  {isComplex ? (
                    <ComplexValueTypeIcon keyName={keyName} type={declared} />
                  ) : readOnly ? (
                    <ReadOnlyTypeIcon keyName={keyName} type={declared} />
                  ) : (
                    <TypeIconButton keyName={keyName} type={declared} onChangeType={onChangeType} />
                  )}
                  <div className={PROPERTY_LABEL_WIDTH_CLASS}>
                    {rename?.state ? (
                      <RenameInput
                        keyName={keyName}
                        draft={rename.state.draft}
                        error={rename.state.error}
                        onChangeDraft={rename.onChangeDraft}
                        onCommit={rename.onCommit}
                        onCancel={rename.onCancel}
                      />
                    ) : (
                      <KeyNameButton
                        keyName={keyName}
                        onBegin={rename?.onBegin}
                        disabled={!rename}
                      />
                    )}
                  </div>
                </>
              )}
            </div>
            {isDuplicate ? (
              <span
                data-testid="property-duplicate-marker"
                data-key={keyName}
                title={t`Duplicate name "${keyName}"`}
                className="flex size-4 items-center justify-center text-warning"
              >
                <AlertTriangle className="size-3.5" />
              </span>
            ) : null}
            <div
              className={`min-w-0 flex-1 @max-[26rem]/prow:order-last ${PROPERTY_VALUE_WRAP_CLASS}`}
            >
              <Widget
                key={`widget-${resetCounter}`}
                keyName={keyName}
                value={value}
                widgetType={declared}
                path={rowPath}
                coverScope={coverScope}
                readOnly={readOnly}
                onCommit={onCommit}
              />
            </div>
            {badge ? <div className="shrink-0 min-h-7 flex items-center">{badge}</div> : null}
            {actionSlot}
            {onRemove ? (
              <Button
                type="button"
                data-testid="property-remove-button"
                data-key={keyName}
                aria-label={t`Remove ${keyName}`}
                onClick={onRemove}
                variant="ghost"
                size="icon-sm"
                className="flex shrink-0 items-center justify-center rounded text-muted-foreground/0 hover:bg-muted hover:text-foreground focus-visible:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:text-muted-foreground pointer-coarse:text-muted-foreground pointer-coarse:not-group-focus-within/property:sr-only"
              >
                <Trash2 className="size-3.5" />
              </Button>
            ) : null}
          </div>
          {error ? (
            <div
              role="alert"
              data-testid="property-error"
              data-key={keyName}
              className={`ps-9 text-[10px] text-destructive ${PROPERTY_VALUE_INSET_CLASS}`}
            >
              {error}
            </div>
          ) : null}
          {notice === undefined ? null : (
            <div
              role="status"
              data-testid="property-notice"
              data-key={keyName}
              className={`ps-9 text-[10px] text-muted-foreground ${PROPERTY_VALUE_INSET_CLASS}`}
            >
              {notice}
            </div>
          )}
        </>
      )}
    </SortableShell>
  );
}

function SortableShell({
  sortableId,
  keyName,
  declared,
  error,
  isDuplicate,
  readOnly,
  reservesHandleSpace,
  isComplex,
  onMoveUp,
  onMoveDown,
  children,
}: {
  sortableId: string | undefined;
  keyName: string;
  declared: FrontmatterType;
  error?: string | null;
  isDuplicate: boolean;
  readOnly: boolean;
  reservesHandleSpace: boolean;
  isComplex: boolean;
  onMoveUp: (() => void) | undefined;
  onMoveDown: (() => void) | undefined;
  children: (dragHandle: ReactNode) => ReactNode;
}) {
  if (sortableId) {
    return (
      <SortableRowBody
        sortableId={sortableId}
        keyName={keyName}
        declared={declared}
        error={error}
        isDuplicate={isDuplicate}
        isComplex={isComplex}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
      >
        {children}
      </SortableRowBody>
    );
  }
  const dragHandleSlot = reservesHandleSpace ? (
    <span aria-hidden className="h-7 w-4 shrink-0" />
  ) : null;
  return (
    <div
      tabIndex={-1}
      className="group group/property @container/prow relative py-0.5 outline-none"
      data-testid="property-row"
      data-key={keyName}
      data-widget-type={declared}
      data-read-only={readOnly || undefined}
      data-error={error ?? undefined}
      data-duplicate={isDuplicate || undefined}
      data-complex-value={isComplex || undefined}
    >
      {children(dragHandleSlot)}
    </div>
  );
}

const MENU_FOCUS_BY_KEY: Partial<Record<string, 'first' | 'last'>> = {
  ArrowDown: 'first',
  ArrowUp: 'last',
};

const SORTABLE_ROW_BEING_DRAGGED = '[aria-roledescription="sortable"][aria-pressed="true"]';

function SortableRowBody({
  sortableId,
  keyName: rawKeyName,
  declared,
  error,
  isDuplicate,
  isComplex,
  onMoveUp,
  onMoveDown,
  children,
}: {
  sortableId: string;
  keyName: string;
  declared: FrontmatterType;
  error?: string | null;
  isDuplicate: boolean;
  isComplex: boolean;
  onMoveUp: (() => void) | undefined;
  onMoveDown: (() => void) | undefined;
  children: (dragHandle: ReactNode) => ReactNode;
}) {
  const { t } = useLingui();
  const keyName = escapeNameForDisplay(rawKeyName);
  const { active, attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: sortableId });
  const gripRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuFocusOnOpen = useRef<'first' | 'last' | null>(null);
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const movable = onMoveUp !== undefined || onMoveDown !== undefined;
  if (moveMenuOpen && !movable) setMoveMenuOpen(false);

  const openMoveMenu = (focus: 'first' | 'last' | null): boolean => {
    if (!movable || active !== null || document.querySelector(SORTABLE_ROW_BEING_DRAGGED)) {
      return false;
    }
    menuFocusOnOpen.current = focus;
    setMoveMenuOpen(true);
    return true;
  };

  useEffect(() => {
    const focus = menuFocusOnOpen.current;
    menuFocusOnOpen.current = null;
    if (!moveMenuOpen || focus === null) return;
    const frame = requestAnimationFrame(() => {
      const items = menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])',
      );
      if (!items || items.length === 0) return;
      items[focus === 'first' ? 0 : items.length - 1]?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [moveMenuOpen]);
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
    zIndex: isDragging ? 1 : undefined,
  };
  const dragHandle = (
    <>
      <Button
        ref={gripRef}
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="property-drag-handle"
        data-key={rawKeyName}
        aria-label={t`Drag ${keyName} to reorder`}
        aria-haspopup={movable ? 'menu' : undefined}
        aria-expanded={movable ? moveMenuOpen : undefined}
        aria-keyshortcuts={movable ? 'ArrowDown ArrowUp' : undefined}
        {...attributes}
        {...listeners}
        onKeyDown={(event) => {
          listeners?.onKeyDown?.(event);
          const focus = MENU_FOCUS_BY_KEY[event.key];
          if (focus !== undefined && openMoveMenu(focus)) event.preventDefault();
        }}
        onClick={() => openMoveMenu(null)}
        className="h-7 w-4 shrink-0 cursor-grab touch-none px-0 text-muted-foreground/0 hover:text-foreground focus-visible:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing aria-expanded:text-foreground group-hover:text-muted-foreground/60 pointer-coarse:text-muted-foreground"
      >
        <GripVertical className="size-3.5" />
      </Button>
      <DropdownMenu open={moveMenuOpen} onOpenChange={setMoveMenuOpen}>
        <DropdownMenuContent
          ref={menuRef}
          anchor={gripRef}
          finalFocus={gripRef}
          aria-label={t`Move ${keyName}`}
        >
          <DropdownMenuItem disabled={onMoveUp === undefined} onClick={onMoveUp}>
            <ArrowUp aria-hidden />
            <Trans>Move up</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={onMoveDown === undefined} onClick={onMoveDown}>
            <ArrowDown aria-hidden />
            <Trans>Move down</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
  return (
    <div
      ref={setNodeRef}
      style={style}
      tabIndex={-1}
      className="group group/property @container/prow relative py-0.5 outline-none"
      data-testid="property-row"
      data-key={rawKeyName}
      data-widget-type={declared}
      data-error={error ?? undefined}
      data-duplicate={isDuplicate || undefined}
      data-complex-value={isComplex || undefined}
      data-dragging={isDragging || undefined}
    >
      {children(dragHandle)}
    </div>
  );
}

function ComplexValueTypeIcon({ keyName, type }: { keyName: string; type: FrontmatterType }) {
  const { t } = useLingui();
  const Icon = TYPE_ICON[type];
  return (
    <span
      role="img"
      data-testid="type-icon-static"
      data-key={keyName}
      data-type={type}
      aria-label={t`${keyName} type: complex value (nested; read-only)`}
      className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground"
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </span>
  );
}

function ReadOnlyTypeIcon({ keyName, type }: { keyName: string; type: FrontmatterType }) {
  const Icon = TYPE_ICON[type];
  return (
    <span
      aria-hidden
      data-testid="type-icon-static"
      data-key={keyName}
      data-type={type}
      className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground"
    >
      <Icon className="size-3.5" />
    </span>
  );
}

interface RenameInputProps {
  keyName: string;
  draft: string;
  error: string | null;
  onChangeDraft: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}

function RenameInput({
  keyName,
  draft,
  error,
  onChangeDraft,
  onCommit,
  onCancel,
}: RenameInputProps) {
  const { t } = useLingui();
  const errorId = error ? `property-rename-error-${keyName}` : undefined;
  return (
    <div>
      <Input
        data-testid="property-name-rename-input"
        data-key={keyName}
        type="text"
        value={draft}
        autoFocus
        aria-label={t`Rename ${keyName}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        onChange={(e) => onChangeDraft(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        className="h-7 border-transparent bg-transparent dark:bg-transparent px-2 text-sm shadow-none focus-visible:border-transparent focus-visible:bg-muted focus-visible:ring-0 rounded-sm dark:focus-visible:bg-muted"
      />
      {error ? (
        <div
          id={errorId}
          data-testid="property-name-rename-error"
          className="text-[10px] text-destructive"
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}

function KeyNameButton({
  keyName,
  onBegin,
  disabled,
}: {
  keyName: string;
  onBegin: (() => void) | undefined;
  disabled: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      data-testid="property-name-button"
      data-key={keyName}
      onClick={onBegin}
      disabled={disabled}
      className="block h-7 w-full truncate px-2 py-0.5 text-left text-sm rounded-sm font-normal text-muted-foreground hover:bg-transparent hover:text-foreground disabled:opacity-100 disabled:cursor-default"
    >
      {keyName}
    </Button>
  );
}

function PlaceholderIdentity({ keyName, type }: { keyName: string; type: FrontmatterType }) {
  const Icon = TYPE_ICON[type];
  return (
    <>
      <span
        aria-hidden
        data-testid="property-placeholder-icon"
        data-key={keyName}
        className="flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground/60"
      >
        <Icon className="size-3.5" />
      </span>
      <div className={PROPERTY_LABEL_WIDTH_CLASS}>
        <span
          data-testid="property-placeholder-name"
          data-key={keyName}
          className="block h-7 truncate px-2 py-1.5 text-sm leading-tight text-muted-foreground/60"
        >
          {keyName}
        </span>
      </div>
    </>
  );
}

interface AddPropertyRowProps {
  draft: AddDraft;
  onChangeName: (next: string) => void;
  onChangeType: (next: FrontmatterType) => void;
  onChangeValue: (next: FrontmatterValue | null) => void;
  onCommit: (valueOverride?: FrontmatterValue | null) => void;
  onCancel: () => void;
  rowId?: string;
  autoFocus?: 'name' | 'none';
  notice?: string | null;
}

export function AddPropertyRow({
  draft,
  onChangeName,
  onChangeType,
  onChangeValue,
  onCommit,
  onCancel,
  rowId = '__add__',
  autoFocus = 'name',
  notice = null,
}: AddPropertyRowProps) {
  const { t } = useLingui();
  const errorIdBase = useId();
  const errorId = draft.error ? `add-property-error-${errorIdBase}` : undefined;
  const valueInvalid = draft.error !== null && draft.errorField === 'value';
  const nameInputRef = useRef<HTMLInputElement>(null);
  const isAddDisabled = draft.name.trim() === '' || isFrontmatterValueEmpty(draft.value);

  function restoreNameFocus(): false {
    queueMicrotask(() => {
      const input = nameInputRef.current;
      if (input && input.ownerDocument.activeElement === input.ownerDocument.body) {
        input.focus({ preventScroll: true });
      }
    });
    return false;
  }

  return (
    <div
      className="mt-1 rounded border border-dashed bg-background/40 p-1 @container/prow"
      data-testid="add-property-row"
      data-key={rowId}
    >
      <div className={PROPERTY_ROW_LINE_CLASS}>
        <TypeIconButton
          keyName="__add__"
          type={draft.type}
          onChangeType={onChangeType}
          finalFocus={restoreNameFocus}
        />
        <AddPropertyNameField
          rowId={rowId}
          value={draft.name}
          inputRef={nameInputRef}
          autoFocus={autoFocus === 'name'}
          error={draft.error !== null && !valueInvalid}
          errorId={valueInvalid ? undefined : errorId}
          onChange={onChangeName}
          onCommit={onCommit}
          onCancel={onCancel}
        />
        <div className="min-w-0 flex-1 @max-[26rem]/prow:order-last @max-[26rem]/prow:mt-0.5 @max-[26rem]/prow:basis-full @max-[26rem]/prow:ps-[2rem]">
          <Widget
            keyName="__add__"
            value={draft.value}
            widgetType={draft.type}
            path={ADD_ROW_PATH}
            onCommit={onChangeValue}
            onSubmit={onCommit}
            onClear={() => onChangeValue(null)}
            invalid={valueInvalid}
            describedBy={valueInvalid ? errorId : undefined}
          />
        </div>

        <Button
          type="button"
          data-testid="add-property-commit"
          onClick={() => onCommit()}
          disabled={isAddDisabled}
          size="sm"
          className="rounded bg-primary text-xs text-primary-foreground hover:bg-primary/90"
        >
          <Trans>Add</Trans>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="add-property-cancel"
          onClick={onCancel}
          aria-label={t`Cancel`}
          className="rounded px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {draft.error ? (
        <div
          id={errorId}
          role="alert"
          data-testid="add-property-error"
          className="mt-0.5 ps-7 text-[10px] text-destructive"
        >
          {draft.error}
        </div>
      ) : null}
      <div
        role="status"
        data-testid="add-property-notice"
        className="mt-0.5 ps-7 text-[10px] text-muted-foreground empty:mt-0"
      >
        {notice}
      </div>
    </div>
  );
}

interface WidgetProps {
  keyName: string;
  value: FrontmatterValue | null;
  widgetType: FrontmatterType;
  path: ReadonlyArray<string | number>;
  coverScope?: PageCoverScope;
  readOnly?: boolean;
  onCommit: CommitHandler<FrontmatterValue>;
  onSubmit?: (next: FrontmatterValue | null) => void;
  onClear?: () => void;
  invalid?: boolean;
  describedBy?: string;
}

function Widget({
  keyName,
  value,
  widgetType,
  path,
  coverScope,
  readOnly = false,
  onCommit,
  onSubmit,
  onClear,
  invalid,
  describedBy,
}: WidgetProps) {
  if (keyName === 'icon') {
    const str = typeof value === 'string' ? value : '';
    return <PageIconWidget keyName={keyName} value={str} readOnly={readOnly} onCommit={onCommit} />;
  }
  if (keyName === 'cover' || keyName === 'banner') {
    const str = typeof value === 'string' ? value : '';
    return (
      <PageCoverWidget
        keyName={keyName}
        value={str}
        readOnly={readOnly}
        onCommit={onCommit}
        coverScope={coverScope ?? null}
      />
    );
  }
  const known = value ?? '';
  if (isPlainObjectValue(known)) {
    return (
      <ObjectWidget
        keyName={keyName}
        value={known}
        path={path}
        depth={path.length - 1}
        readOnly={readOnly}
      />
    );
  }
  if (isArrayOfObjectsValue(known)) {
    return (
      <ArrayOfObjectsWidget
        keyName={keyName}
        value={known}
        path={path}
        depth={path.length - 1}
        readOnly={readOnly}
      />
    );
  }
  if (isComplexValue(known)) {
    return <ComplexValueWidget keyName={keyName} value={known} />;
  }
  if (widgetType === 'list') {
    const arr = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return (
      <ListWidget
        keyName={keyName}
        value={arr}
        readOnly={readOnly}
        onCommit={onCommit}
        invalid={invalid}
        describedBy={describedBy}
      />
    );
  }
  if (widgetType === 'boolean') {
    const bool = typeof value === 'boolean' ? value : false;
    return <BooleanWidget keyName={keyName} value={bool} readOnly={readOnly} onCommit={onCommit} />;
  }
  if (widgetType === 'number') {
    const num = typeof value === 'number' || value === null ? value : 0;
    return (
      <NumberWidget
        keyName={keyName}
        value={num}
        readOnly={readOnly}
        onCommit={onCommit}
        onSubmit={onSubmit}
        onClear={onClear}
        invalid={invalid}
        describedBy={describedBy}
      />
    );
  }
  if (widgetType === 'date') {
    const str = typeof value === 'string' ? value : '';
    return (
      <DateWidget
        keyName={keyName}
        value={str}
        readOnly={readOnly}
        onCommit={onCommit}
        onSubmit={onSubmit}
        onClear={onClear}
        invalid={invalid}
        describedBy={describedBy}
      />
    );
  }
  const str =
    typeof known === 'string' ? known : Array.isArray(known) ? known.join(', ') : String(known);
  return (
    <TextWidget
      keyName={keyName}
      value={str}
      readOnly={readOnly}
      onCommit={onCommit}
      onSubmit={onSubmit}
      invalid={invalid}
      describedBy={describedBy}
    />
  );
}
