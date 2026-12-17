/**
 * Descriptor-dispatch NodeView: a render-failed descriptor auto-converts to an editable
 * `rawMdxFallback`, and NodeViewContent is always rendered rather than hidden (precedent #no-hidden-content).
 */

import type { Popover as BasePopover } from '@base-ui/react/popover';
import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import {
  incrementJsxActionAborted,
  incrementJsxAutoConvertFailed,
  incrementJsxAutoConvertSucceeded,
  incrementJsxChromeDeleteFailed,
  incrementJsxKeyboardDeleteFailed,
  incrementJsxMoveFailed,
  incrementJsxPopoverCloseRestoreFailed,
  incrementJsxStuckCopyFailed,
  incrementJsxStuckDeleteFailed,
  type JsxNodeAction,
} from '@inkeep/openknowledge-core/metrics/parse-health';
import { propToMdxJsxAttribute } from '@inkeep/openknowledge-core/registry';
import { Trans, useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeViewContent, NodeViewWrapper } from '@tiptap/react';
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  Maximize2,
  MessageSquare,
  Pencil,
  Settings2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import type { XmlElement } from 'yjs';
import { emitStartComment } from '@/comments/thread-bus';
import { canStartCommentAgents } from '@/comments/use-mentionable-agents';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { useOptionalPageList } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { hashFromDocPath, hashFromMirrorSource } from '@/lib/doc-hash';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { isShownBrainFileAddress } from '@/lib/own-link-hand-off';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '../../components/ui/base-popover.tsx';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { isLiveBoardSrc } from '../components/board-src.ts';
import { DescriptorPlaceholder } from '../components/DescriptorPlaceholder.tsx';
import { type JsxChildHandle, JsxComponentHostProvider } from '../components/jsx-host-context.tsx';
import {
  LazyCodePreviewEditModal,
  preloadCodePreviewEditModal,
} from '../components/lazy-code-mirror-surfaces';
import { MermaidLightbox } from '../components/Mermaid';
import { MermaidFilePicker } from '../components/MermaidFilePicker.tsx';
import { mirrorSourcePath } from '../components/mirror-source-pages.ts';
import { emptyStringRemovesProp, PropPanel, settleFocusedProp } from '../components/PropPanel.tsx';
import { useDocumentAccessRefusesEdits, useEditorTakesEdits } from '../document-access';
import { useEditorDocumentIsActive } from '../document-activity-context';
import { getWrapperBridgeId } from '../extensions/selection-state-plugin.ts';
import { useBlockSelection } from '../hooks/use-block-selection.ts';
import {
  mdxFallbackFacts,
  recordMdxFallback,
  selectionInside,
  sourceHash,
} from '../mdx-fallback-diagnostics.ts';
import { markUserTyping } from '../observers.ts';
import { getDescriptor, hasEditableChildren } from '../registry/index.ts';
import {
  resolveDescriptorPlaceholder,
  shouldRenderPlaceholder,
} from '../registry/resolve-descriptor-placeholder.ts';
import type { JsxComponentDescriptor } from '../registry/types.ts';
import { noteRenderFailure } from '../render-failed-sources.ts';
import { moveCaretAfterNode, placeGapCursorAfterNode } from '../selection/place-caret.ts';
import {
  consumeAutoOpen,
  createChildNode,
  focusInsertedComponent,
} from '../slash-command/component-items.tsx';
import { authoredText } from '../utils/authored-text.ts';
import { formatContainerAriaLabel } from '../utils/editor-strings.ts';
import { getEditorView } from '../utils/get-editor-view.ts';
import { reconstructSource } from '../utils/reconstruct-source.ts';
import { WIKI_EMBED_COMPONENTS, wikiEmbedPropsFor } from '../wiki-embed-target.ts';
import {
  autonomousFragmentEditAllowed,
  markAutonomousFragmentEdit,
} from './autonomous-fragment-edit.ts';
import {
  type JsxElementTarget,
  type JsxTargetLoss,
  resolveJsxElement,
  resolveJsxNodeTarget,
} from './jsx-node-target.ts';
import { usePeerRemoval, usePropUploadTargets } from './jsx-panel-subject.ts';
import {
  extractPrimitiveProps,
  JSX_WRAPPER_CLASS,
  jsxChildrenClassName,
  jsxWrapperDataAttributes,
  reportJsxRenderFailure,
  resolveJsxRenderProps,
  resolveJsxSourcePath,
} from './jsx-render-contract.ts';
import { posOfYElement, yElementAtPos } from './y-element-identity.ts';

interface ComponentErrorBoundaryProps {
  children: ReactNode;
  resetKey: string;
  onError: (error: Error) => void;
  descriptorName: string;
  rawComponentName: string;
}

function StuckComponentNotice({
  label,
  readSource,
  onDelete,
}: {
  readonly label: string;
  readonly readSource: () => string;
  readonly onDelete: () => void;
}) {
  const { t } = useLingui();
  const copySource = useCopyAction(readSource);
  return (
    <div
      className="text-xs font-mono text-muted-foreground px-2 py-2 border border-destructive/40 rounded flex items-center gap-2"
      contentEditable={false}
      {...{ [OPT_OUT_ATTR]: 'true' }}
    >
      <span className="flex-1">{label}</span>
      <CopyLabelButton action={copySource} label={t`Copy source`} face="inline-link" />
      <button type="button" className="text-xs underline hover:no-underline" onClick={onDelete}>
        {t`Delete`}
      </button>
    </div>
  );
}

function ComponentErrorFallback({ children }: FallbackProps & { children?: ReactNode }) {
  return <div className="jsx-component-error-fallback">{children}</div>;
}

function ComponentErrorBoundary(props: ComponentErrorBoundaryProps) {
  const { children, resetKey, onError, descriptorName, rawComponentName } = props;
  return (
    <ErrorBoundary
      resetKeys={[resetKey]}
      onError={(error, info) => {
        onError(reportJsxRenderFailure(descriptorName, rawComponentName, error, info));
      }}
      fallbackRender={(fbProps) => (
        <ComponentErrorFallback {...fbProps}>{children}</ComponentErrorFallback>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

export function stableHash(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableHash).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableHash(v)}`).join(',')}}`;
}

interface ElementJsxAttrs extends Record<string, unknown> {
  kind: 'element';
  props: Record<string, unknown>;
}

export function getElementJsxAttrs(attrs: Record<string, unknown>): ElementJsxAttrs | null {
  return attrs.kind === 'element' ? (attrs as ElementJsxAttrs) : null;
}

export function jsxPropsKey(element: PmNode): string {
  return stableHash(getElementJsxAttrs(element.attrs)?.props ?? null);
}

function jsxContentKey(element: PmNode): string {
  const parts = [jsxPropsKey(element)];
  element.descendants((inner) => {
    parts.push(inner.isText ? (inner.text ?? '') : `${inner.type.name}:${jsxPropsKey(inner)}`);
  });
  return stableHash(parts);
}

function isMdxJsxAttributeNamed(attribute: unknown, names: ReadonlySet<string>): boolean {
  if (attribute == null || typeof attribute !== 'object') return false;
  const { type, name } = attribute as Record<string, unknown>;
  return type === 'mdxJsxAttribute' && typeof name === 'string' && names.has(name);
}

function attributesWithEditedProp(
  attributes: readonly unknown[],
  propName: string,
  value: unknown,
): unknown[] {
  const edited = new Set([propName]);
  return attributes.map((attribute) =>
    isMdxJsxAttributeNamed(attribute, edited) ? propToMdxJsxAttribute(propName, value) : attribute,
  );
}

export function sourceTextShown(props: Record<string, unknown>, propName: string): string {
  const value = props[propName];
  return typeof value === 'string' ? value : '';
}

export function attrsWithSavedSource(
  attrs: Record<string, unknown>,
  propName: string,
  value: unknown,
): ElementJsxAttrs | null {
  const elementAttrs = getElementJsxAttrs(attrs);
  if (!elementAttrs || sourceTextShown(elementAttrs.props, propName) === value) return null;
  return {
    ...elementAttrs,
    ...(Array.isArray(elementAttrs.attributes)
      ? { attributes: attributesWithEditedProp(elementAttrs.attributes, propName, value) }
      : {}),
    props: { ...elementAttrs.props, [propName]: value },
    sourceDirty: true,
  };
}

export function attrsWithChangedProp(
  elementAttrs: ElementJsxAttrs,
  descriptor: Pick<JsxComponentDescriptor, 'props'>,
  propName: string,
  value: unknown,
): ElementJsxAttrs {
  const legacyNames = descriptor.props.find((prop) => prop.name === propName)?.legacyNames ?? [];
  const removedNames = new Set(value === undefined ? [propName, ...legacyNames] : legacyNames);
  const nextProps: Record<string, unknown> = { ...elementAttrs.props };
  for (const removedName of removedNames) delete nextProps[removedName];
  if (value !== undefined) nextProps[propName] = value;
  if (
    propName === 'src' &&
    elementAttrs.componentName === 'CommonMarkImage' &&
    value !== elementAttrs.props.src
  ) {
    delete nextProps.sourceUrl;
  }
  if (
    propName === 'target' &&
    WIKI_EMBED_COMPONENTS.has(elementAttrs.componentName) &&
    typeof value === 'string' &&
    value !== elementAttrs.props.target
  ) {
    Object.assign(nextProps, wikiEmbedPropsFor(value));
  }
  const attributes = Array.isArray(elementAttrs.attributes) ? elementAttrs.attributes : [];
  const kept =
    removedNames.size === 0
      ? attributes
      : attributes.filter((attribute) => !isMdxJsxAttributeNamed(attribute, removedNames));
  return {
    ...elementAttrs,
    attributes: value === undefined ? kept : attributesWithEditedProp(kept, propName, value),
    props: nextProps,
    sourceDirty: true,
  };
}

const MAX_AUTO_CONVERT_ATTEMPTS = 3;

const CONTENT_THAT_HANDLES_ITS_OWN_CLICK =
  'a[href], button, input, select, textarea, summary, label, video, audio, iframe, canvas, img:not([hidden])';

const PANEL_LEFT_REASONS: ReadonlySet<string> = new Set([
  'outside-press',
  'focus-out',
  'trigger-press',
] as const satisfies readonly BasePopover.Root.ChangeEventReason[]);

export function JsxComponentView({ node, editor, extension, getPos, selected }: NodeViewProps) {
  const { t } = useLingui();
  const sourceDocumentPath = resolveJsxSourcePath(extension.options, editor);
  const isActiveDocument = useEditorDocumentIsActive();
  const editable = useEditorTakesEdits(editor);
  const isActiveDocumentRef = useRef(isActiveDocument);
  useLayoutEffect(() => {
    isActiveDocumentRef.current = isActiveDocument;
  }, [isActiveDocument]);
  const commentReachesAgents = canStartCommentAgents();
  const CommentIcon = commentReachesAgents ? Sparkles : MessageSquare;
  const descriptor = getDescriptor(node.attrs.componentName as string);
  const [renderError, setRenderError] = useState<Error | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [panelFocusProp, setPanelFocusProp] = useState<string | undefined>(undefined);
  const [panelClosedByActivation, setPanelClosedByActivation] = useState(false);
  if (popoverOpen && panelClosedByActivation) setPanelClosedByActivation(false);
  const panelInteractedOutside = useRef(false);
  const placeholderRef = useRef<HTMLDivElement>(null);
  const wasSelected = useRef(false);

  useLayoutEffect(() => {
    if (!isActiveDocument) return;
    setPopoverOpen(false);
    setPanelClosedByActivation(true);
  }, [isActiveDocument]);

  const pos = typeof getPos === 'function' ? getPos() : undefined;
  const isEmbedded = useIsEmbedded();
  const pageList = useOptionalPageList();

  let isChildOfComponent = false;
  let siblingIndex = 0;
  let siblingCount = 1;
  try {
    if (pos !== undefined) {
      const $pos = editor.state.doc.resolve(pos);
      if ($pos.depth > 0 && $pos.parent.type.name === 'jsxComponent') {
        isChildOfComponent = true;
        siblingIndex = $pos.index($pos.depth);
        siblingCount = $pos.parent.childCount;
      }
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
  }
  const canMoveUp = isChildOfComponent && siblingIndex > 0;
  const canMoveDown = isChildOfComponent && siblingIndex < siblingCount - 1;

  const blockSelection = useBlockSelection(editor);
  const wrapperBridgeId = typeof pos === 'number' ? getWrapperBridgeId(editor.state, pos) : null;
  const isRangeEncompassed =
    wrapperBridgeId !== null &&
    (blockSelection?.rangeEncompassedBlockIds.has(wrapperBridgeId) ?? false);
  const chainLeafBridgeId = blockSelection?.ancestorChain.at(-1)?.bridgeId ?? null;
  const isInnermostInChain = wrapperBridgeId !== null && chainLeafBridgeId === wrapperBridgeId;
  const isInnermostSelected = selected && !isRangeEncompassed && isInnermostInChain;
  const hasChildSelected =
    wrapperBridgeId !== null &&
    !isInnermostInChain &&
    (blockSelection?.ancestorChain.some((entry) => entry.bridgeId === wrapperBridgeId) ?? false);
  const selectionOrigin =
    isInnermostSelected && blockSelection ? blockSelection.selectionOrigin : undefined;
  const isDraggingSelf = isInnermostSelected && (blockSelection?.isDragging ?? false);

  const hasEditableProps = descriptor.props.some(
    (p) => !('hidden' in p && p.hidden) && p.type !== 'reactnode',
  );

  const currentProps = (node.attrs.props as Record<string, unknown>) ?? {};
  const primitiveProps = extractPrimitiveProps(node.attrs, descriptor);
  const needsConfig =
    hasEditableProps &&
    descriptor.props.some((p) => {
      if (p.type !== 'string') return false;
      if (!p.required) return false;
      if ('hidden' in p && p.hidden) return false;
      return !Object.hasOwn(primitiveProps, p.name);
    });

  const showPlaceholder = shouldRenderPlaceholder(descriptor, currentProps);
  const resolvedPlaceholder = showPlaceholder ? resolveDescriptorPlaceholder(descriptor) : null;

  const isSelfClosingLeaf = !hasEditableChildren(descriptor);

  const editableSource: { propName: string; language: 'mermaid' | 'latex' } | null =
    descriptor.name === 'MermaidFence'
      ? { propName: 'chart', language: 'mermaid' }
      : descriptor.name === 'Math' ||
          descriptor.name === 'DollarMath' ||
          descriptor.name === 'MathFence'
        ? { propName: 'formula', language: 'latex' }
        : null;
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [diagramLightboxOpen, setDiagramLightboxOpen] = useState(false);
  const [boardLightboxOpen, setBoardLightboxOpen] = useState(false);

  const isSourceBearing = editableSource !== null;
  const sourcePropValue = editableSource ? currentProps[editableSource.propName] : undefined;
  const showSourcePlaceholder =
    isSourceBearing &&
    !hasEditableProps &&
    editable &&
    (typeof sourcePropValue !== 'string' || sourcePropValue.trim() === '');
  const sourcePlaceholder = showSourcePlaceholder ? resolveDescriptorPlaceholder(descriptor) : null;

  useEffect(() => {
    if (
      editable &&
      isActiveDocument &&
      selected &&
      !wasSelected.current &&
      (hasEditableProps || isSourceBearing) &&
      consumeAutoOpen(pos)
    ) {
      if (hasEditableProps) {
        setPanelFocusProp(undefined);
        setPopoverOpen(true);
      } else {
        setEditModalOpen(true);
      }
    }
    wasSelected.current = selected;
  }, [selected, hasEditableProps, isSourceBearing, pos, editable, isActiveDocument]);

  const renderProps = resolveJsxRenderProps(
    descriptor,
    primitiveProps,
    sourceDocumentPath,
    pageList,
  );
  const lightboxRenderChart =
    descriptor.name === 'MermaidFence' && typeof renderProps.chart === 'string'
      ? renderProps.chart
      : null;
  const expandableChart =
    lightboxRenderChart !== null && lightboxRenderChart.trim() !== '' ? lightboxRenderChart : null;
  const diagramExpandable = expandableChart !== null;
  useEffect(() => {
    if (!diagramExpandable) setDiagramLightboxOpen(false);
  }, [diagramExpandable]);
  const boardExpandable = descriptor.name === 'Excalidraw' && isLiveBoardSrc(renderProps.src);
  useEffect(() => {
    if (!boardExpandable) setBoardLightboxOpen(false);
  }, [boardExpandable]);
  const resetKey = `${descriptor.name}::${stableHash(primitiveProps)}`;

  const showChangeNotice = (reason: JsxTargetLoss) => {
    toast.show({
      title:
        reason === 'removed'
          ? t`This component was removed.`
          : t`This component changed. Try again.`,
      tone: 'info',
    });
  };

  const recordAbortedAction = (action: JsxNodeAction, reason: JsxTargetLoss) => {
    incrementJsxActionAborted(action);
    console.warn(
      JSON.stringify({
        event: 'jsx-component-action-aborted',
        action,
        reason,
        component: descriptor.name === '*' ? 'wildcard' : descriptor.name,
        rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
      }),
    );
  };

  const reportAbortedAction = (action: JsxNodeAction, reason: JsxTargetLoss) => {
    recordAbortedAction(action, reason);
    showChangeNotice(reason);
  };

  const resolveActionTarget = (action: JsxNodeAction) => {
    const target = resolveJsxNodeTarget(editor.state.doc, getPos, node);
    if (target.kind !== 'current') {
      reportAbortedAction(action, target.kind);
      return null;
    }
    return target;
  };

  const resolveElementTarget = (): JsxElementTarget | JsxTargetLoss =>
    resolveJsxElement(editor.state.doc, getPos, node);

  const resolveElementActionTarget = (action: JsxNodeAction) => {
    const target = resolveElementTarget();
    if (typeof target === 'string') {
      reportAbortedAction(action, target);
      return null;
    }
    return target;
  };

  const panelSubjectNow = (): { element: XmlElement; propsKey: string } | null => {
    const target = resolveElementTarget();
    if (typeof target === 'string') return null;
    const element = yElementAtPos(editor.state, target.pos);
    return element ? { element, propsKey: jsxPropsKey(target.node) } : null;
  };

  const panelSubject = useRef<ReturnType<typeof panelSubjectNow>>(null);
  const editedHere = useRef(false);
  useLayoutEffect(() => {
    const shown = popoverOpen ? panelSubjectNow() : null;
    const opened = panelSubject.current;
    if (!popoverOpen || !opened || editedHere.current) {
      panelSubject.current = shown;
    } else if (shown?.element !== opened.element || shown.propsKey !== opened.propsKey) {
      setPopoverOpen(false);
      showChangeNotice(shown ? 'changed' : 'removed');
    }
    editedHere.current = false;
  });

  usePeerRemoval({ editor, getPos }, isActiveDocument && popoverOpen, () =>
    showChangeNotice('removed'),
  );

  const pickUploadTarget = usePropUploadTargets({
    editor,
    documentPath: () => resolveJsxSourcePath(extension.options, editor),
    locate: resolveElementTarget,
    write: (propName, url) => {
      const target = resolveElementTarget();
      if (typeof target !== 'string') {
        setElementProp(target.pos, target.node, descriptor, propName, url);
      }
    },
    onTargetLost: (loss) => recordAbortedAction('edit-properties', loss),
  });

  const insertChild = (childName: string) => {
    const target = resolveActionTarget('insert-child');
    if (!target) return;
    const insertPos = target.pos + 1 + target.node.content.size;
    editor.chain().focus().insertContentAt(insertPos, createChildNode(childName)).run();
    focusInsertedComponent(editor, insertPos, getDescriptor(childName));
  };

  const setElementProp = (
    elementPos: number,
    element: typeof node,
    elementDescriptor: JsxComponentDescriptor,
    propName: string,
    value: unknown,
  ) => {
    const elementAttrs = getElementJsxAttrs(element.attrs);
    if (!elementAttrs) return;
    editedHere.current = true;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(
        elementPos,
        null,
        attrsWithChangedProp(elementAttrs, elementDescriptor, propName, value),
      ),
    );
    markUserTyping();
  };

  const changeProp = (propName: string, value: unknown) => {
    const target = resolveElementActionTarget('edit-properties');
    if (target) setElementProp(target.pos, target.node, descriptor, propName, value);
  };

  const setElementTextProp = (
    elementPos: number,
    element: typeof node,
    elementDescriptor: JsxComponentDescriptor,
    propName: string,
    text: string,
  ) => {
    const propDef = elementDescriptor.props.find((prop) => prop.name === propName);
    const value = text === '' && emptyStringRemovesProp(propDef) ? undefined : text;
    if (getElementJsxAttrs(element.attrs)?.props[propName] === value) return;
    setElementProp(elementPos, element, elementDescriptor, propName, value);
  };

  const changeTextProp = (propName: string, text: string) => {
    const target = resolveElementActionTarget('edit-properties');
    if (target) setElementTextProp(target.pos, target.node, descriptor, propName, text);
  };

  const changeTextPropFrom = (propName: string, from: string, text: string): boolean => {
    const target = resolveElementActionTarget('edit-properties');
    if (!target) return false;
    if (authoredText(extractPrimitiveProps(target.node.attrs, descriptor)[propName]) !== from) {
      return false;
    }
    setElementTextProp(target.pos, target.node, descriptor, propName, text);
    return true;
  };

  const childrenNamed = (parentPos: number, parent: typeof node, childName: string) => {
    const named: { pos: number; child: typeof node }[] = [];
    parent.forEach((child, offset) => {
      if (child.attrs.componentName === childName)
        named.push({ pos: parentPos + 1 + offset, child });
    });
    return named;
  };

  const trackChild = (childName: string, nth: number): JsxChildHandle | null => {
    const parent = resolveElementTarget();
    if (typeof parent === 'string') return null;
    const started = childrenNamed(parent.pos, parent.node, childName)[nth];
    const element = started ? yElementAtPos(editor.state, started.pos) : null;
    if (!element) return null;
    const startedKey = jsxContentKey(started.child);
    const locate = () => {
      const childPos = posOfYElement(editor.state, element);
      if (childPos === null) return 'removed';
      const target = resolveElementTarget();
      if (typeof target === 'string') return 'changed';
      const named = childrenNamed(target.pos, target.node, childName);
      const ordinal = named.findIndex(({ pos }) => pos === childPos);
      if (ordinal < 0 || jsxContentKey(named[ordinal].child) !== startedKey) return 'changed';
      return { ...named[ordinal], ordinal };
    };
    return {
      ordinal: () => {
        const at = locate();
        return typeof at === 'string' ? null : at.ordinal;
      },
      setTextProp: (propName, text) => {
        const at = locate();
        if (typeof at === 'string') {
          reportAbortedAction('edit-properties', at);
          return;
        }
        setElementTextProp(at.pos, at.child, getDescriptor(childName), propName, text);
      },
    };
  };

  const unknownComponent = descriptor.name === '*';
  const needsConversion = !unknownComponent && renderError !== null;
  const documentRefusesEdits = useDocumentAccessRefusesEdits();
  const convertedRef = useRef(false);
  const attemptCountRef = useRef(0);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (documentRefusesEdits || !needsConversion || convertedRef.current || stuck) return;

    const source = reconstructSource(node);
    const reason = `Render error in <${descriptor.displayName ?? descriptor.name}>: ${renderError?.message ?? 'unknown'}`;

    const fallbackNode = node.type.schema.nodes.rawMdxFallback.create(
      { reason },
      node.type.schema.text(source),
    );

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const dispatchOnce = () => {
      if (cancelled) return;
      if (!autonomousFragmentEditAllowed(editor)) return;
      const noteFailure = (failureReason: string) => {
        console.warn(
          JSON.stringify({
            event: 'jsx-component-auto-convert-failed',
            component: descriptor.name,
            rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
            reason: failureReason.slice(0, 500),
            retry: attemptCountRef.current,
          }),
        );
        incrementJsxAutoConvertFailed(descriptor.name);
      };
      const failTransiently = (failureReason: string) => {
        noteFailure(failureReason);
        attemptCountRef.current += 1;
        if (attemptCountRef.current < MAX_AUTO_CONVERT_ATTEMPTS) {
          const delay = 50 * (2 ** attemptCountRef.current - 1);
          timeoutId = setTimeout(() => {
            if (cancelled) return;
            dispatchOnce();
          }, delay);
        } else {
          if (!cancelled) setStuck(true);
        }
      };

      const view = getEditorView(editor);
      if (!view) {
        failTransiently('ProseMirror view not mounted');
        return;
      }
      try {
        const target = resolveJsxNodeTarget(view.state.doc, getPos, node);
        if (target.kind !== 'current') return;
        const p = target.pos;
        const inside = selectionInside(view, p, node.nodeSize);
        const focused = view.hasFocus();
        view.dispatch(
          markAutonomousFragmentEdit(view.state.tr.replaceWith(p, p + node.nodeSize, fallbackNode)),
        );
        if (!view.state.doc.nodeAt(p)?.eq(fallbackNode)) {
          noteFailure('the editor did not accept the replacement');
          return;
        }
        convertedRef.current = true;
        noteRenderFailure(source);
        incrementJsxAutoConvertSucceeded(descriptor.name);
        recordMdxFallback(
          editor,
          mdxFallbackFacts(() => ({
            event: 'auto-convert',
            cause: 'render-error',
            attempt: attemptCountRef.current,
            pos: p,
            size: node.nodeSize,
            replacementSize: fallbackNode.nodeSize,
            sourceHash: sourceHash(source),
            selectionInside: inside,
            editorFocused: focused,
          })),
        );
      } catch (err) {
        failTransiently(err instanceof Error ? err.message : String(err));
      }
    };

    const frameId = requestAnimationFrame(dispatchOnce);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };
  }, [documentRefusesEdits, needsConversion, node, editor, getPos, descriptor, renderError, stuck]);

  if (stuck) {
    const descriptorLabel = descriptor.displayName ?? descriptor.name;
    const label = t`<${descriptorLabel}> failed to render (likely a bad prop). Copy the source to see what went wrong, or delete the block.`;
    const readSource = () => {
      try {
        return reconstructSource(node);
      } catch (err) {
        incrementJsxStuckCopyFailed(descriptor.name);
        console.warn(
          JSON.stringify({
            event: 'jsx-component-stuck-copy-failed',
            component: descriptor.name,
            rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
            reason: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
          }),
        );
        throw err;
      }
    };
    const deleteNode = () => {
      try {
        const target = resolveActionTarget('delete-stuck');
        if (!target) return;
        editor.chain().focus().setNodeSelection(target.pos).deleteSelection().run();
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        incrementJsxStuckDeleteFailed(descriptor.name);
        console.warn(
          JSON.stringify({
            event: 'jsx-component-stuck-delete-failed',
            component: descriptor.name,
            rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
            reason: err.message.slice(0, 500),
          }),
        );
      }
    };
    return (
      <NodeViewWrapper className="jsx-component-wrapper my-2">
        <StuckComponentNotice label={label} readSource={readSource} onDelete={deleteNode} />
        <NodeViewContent className="component-children" />
      </NodeViewWrapper>
    );
  }

  if (needsConversion || unknownComponent) {
    const componentName = node.attrs.componentName as string;
    const descriptorLabel = descriptor.displayName ?? descriptor.name;
    const label = unknownComponent
      ? t`Unknown component: ${componentName} — source editable below`
      : t`${descriptorLabel} — render error, source editable below`;
    return (
      <NodeViewWrapper className="jsx-component-wrapper my-2">
        <div className="text-xs font-mono text-muted-foreground px-2 py-1" contentEditable={false}>
          {label}
        </div>
        <NodeViewContent className="component-children" />
      </NodeViewWrapper>
    );
  }

  const Comp = descriptor.Component;
  const deleteDescriptorLabel = descriptor.displayName ?? descriptor.name;
  const settingsDescriptorLabel = descriptor.displayName ?? descriptor.name;
  const propPanelDescriptorLabel = descriptor.displayName ?? descriptor.name;

  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (showPlaceholder || showSourcePlaceholder) return;
    if (!isSelfClosingLeaf || !editable || e.shiftKey) return;
    const target = e.target as HTMLElement;
    if (!e.currentTarget.contains(target)) return;
    if (target.closest('.jsx-component-chrome')) return;
    if (target.closest('.jsx-add-child-pill, .jsx-empty-child-placeholder')) return;
    if (target.closest(CONTENT_THAT_HANDLES_ITS_OWN_CLICK)) return;
    const readOnlyRegion = target.closest('[contenteditable="false"]');
    if (readOnlyRegion && e.currentTarget.contains(readOnlyRegion)) return;
    const targetNode = resolveJsxNodeTarget(editor.state.doc, getPos, node);
    if (targetNode.kind !== 'current') return;
    editor.chain().focus().setNodeSelection(targetNode.pos).run();
  };

  const openPanelOn = (focusProp: string | undefined) => {
    if (!editable || !isActiveDocument) return;
    const target = resolveActionTarget('open-properties');
    if (!target) return;
    editor.chain().setNodeSelection(target.pos).run();
    setPanelFocusProp(focusProp);
    setPopoverOpen(true);
  };
  const openPanel = () => openPanelOn(undefined);

  const componentLabel = descriptor.displayName ?? descriptor.name;
  const isGroupContainer = Boolean(descriptor.emptyChildName);
  const groupAriaLabel = isGroupContainer
    ? formatContainerAriaLabel(componentLabel, descriptor.emptyChildName, node.childCount)
    : undefined;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;

    if (e.key === 'Backspace' || e.key === 'Delete') {
      if (!isInnermostSelected) return;
      if (!e.currentTarget.contains(target)) return;
      if (target.matches('input, textarea')) return;
      e.preventDefault();
      try {
        const targetNode = resolveActionTarget('delete-keyboard');
        if (!targetNode) return;
        const dispatched = editor
          .chain()
          .focus()
          .setNodeSelection(targetNode.pos)
          .deleteSelection()
          .run();
        if (!dispatched) {
          incrementJsxKeyboardDeleteFailed(descriptor.name);
          console.warn(
            JSON.stringify({
              event: 'jsx-component-keyboard-delete-failed',
              component: descriptor.name,
              rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
              reason: 'chain-dispatch-returned-false',
            }),
          );
        }
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        incrementJsxKeyboardDeleteFailed(descriptor.name);
        console.warn(
          JSON.stringify({
            event: 'jsx-component-keyboard-delete-failed',
            component: descriptor.name,
            rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
            reason: err.message.slice(0, 500),
          }),
        );
      }
      return;
    }

    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (!selected) return;
    if (!isActiveDocument) return;
    if (!editable || !hasEditableProps) return;
    if (target.closest('.jsx-component-chrome')) return;
    if (target.closest('input, textarea, select, button')) return;
    e.preventDefault();
    setPanelFocusProp(undefined);
    setPopoverOpen(true);
  };

  const handleOpenChange = (open: boolean) => {
    if (!open) settleFocusedProp();
    if (open) setPanelFocusProp(undefined);
    setPopoverOpen(open);
    if (open || !isActiveDocument) return;
    requestAnimationFrame(() => {
      try {
        const target = resolveJsxNodeTarget(editor.state.doc, getPos, node);
        if (target.kind !== 'current') return;
        const { pos: p, node: curNode } = target;
        const nodeEnd = p + curNode.nodeSize;
        const selFrom = editor.state.selection.from;
        if (selFrom < p || selFrom >= nodeEnd) return;
        if (
          !isSelfClosingLeaf ||
          (!moveCaretAfterNode(editor.view, p, curNode.nodeSize) &&
            !placeGapCursorAfterNode(editor.view, p, curNode.nodeSize))
        ) {
          editor.chain().setNodeSelection(p).run();
        }
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        incrementJsxPopoverCloseRestoreFailed(descriptor.name);
        console.warn(
          JSON.stringify({
            event: 'jsx-component-popover-close-restore-failed',
            component: descriptor.name,
            rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
            reason: err.message.slice(0, 500),
          }),
        );
      }
    });
  };

  const componentHost =
    typeof getPos === 'function'
      ? {
          editor,
          getPos: () => {
            const target = resolveElementTarget();
            return typeof target === 'string' ? undefined : target.pos;
          },
          addChild:
            editable && descriptor.emptyChildName
              ? () => {
                  const childName = descriptor.emptyChildName as string;
                  insertChild(childName);
                }
              : null,
          updateTextProp: editable ? changeTextProp : null,
          updateTextPropFrom: editable ? changeTextPropFrom : null,
          openProperties: editable && hasEditableProps ? openPanelOn : null,
          trackChild: editable ? trackChild : null,
        }
      : null;

  return (
    <Popover
      open={isActiveDocument && popoverOpen}
      onOpenChange={(open, details) => {
        if (!open && PANEL_LEFT_REASONS.has(details.reason)) panelInteractedOutside.current = true;
        handleOpenChange(open);
      }}
    >
      <NodeViewWrapper
        className={JSX_WRAPPER_CLASS}
        {...jsxWrapperDataAttributes(descriptor, currentProps)}
        data-selected={isInnermostSelected ? 'true' : undefined}
        data-has-child-selected={hasChildSelected ? 'true' : undefined}
        data-range-selected={isRangeEncompassed ? 'true' : undefined}
        data-selection-origin={selectionOrigin}
        data-dragging={isDraggingSelf ? 'true' : undefined}
        data-needs-config={needsConfig ? 'true' : undefined}
        role={isGroupContainer ? 'group' : undefined}
        aria-label={groupAriaLabel}
        tabIndex={isInnermostSelected ? 0 : isSelfClosingLeaf ? undefined : -1}
        {...(!isChildOfComponent
          ? { 'data-drag-handle': '', draggable: 'true' }
          : { draggable: 'false', onDragStart: (e: React.DragEvent) => e.preventDefault() })}
        onClick={handleBodyClick}
        onKeyDown={handleKeyDown}
      >
        <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- stopPropagation required inside PM NodeView
          className="jsx-component-chrome"
          contentEditable={false}
          onMouseDown={(e) => e.stopPropagation()}
          {...{ [OPT_OUT_ATTR]: 'true' }}
        >
          {descriptor.name === 'Embed' &&
            typeof primitiveProps.src === 'string' &&
            /^https?:\/\//i.test(primitiveProps.src) && (
              <a
                href={primitiveProps.src as string}
                target="_blank"
                rel="noopener noreferrer"
                className="jsx-chrome-btn"
                aria-label={
                  isShownBrainFileAddress(primitiveProps.src as string)
                    ? t`Open embedded file`
                    : t`Open embedded URL in a new tab or window`
                }
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  const src = primitiveProps.src as string;
                  if (!isShownBrainFileAddress(src)) dispatchExternalLinkClick(e, src, true);
                }}
              >
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}

          {descriptor.name === 'Mirror' &&
            authoredText(primitiveProps.src) !== '' &&
            (() => {
              const mirrorSrc = authoredText(primitiveProps.src);
              const mirrorName = authoredText(primitiveProps.name);
              const listedSource = mirrorSourcePath(mirrorSrc, pageList?.pages);
              const sourcePath =
                listedSource === undefined
                  ? undefined
                  : pageList?.documentIndex.listedPath(listedSource);
              if (sourcePath === undefined) return null;
              return (
                <a
                  href={
                    mirrorName !== ''
                      ? hashFromMirrorSource(sourcePath, mirrorName)
                      : hashFromDocPath(sourcePath)
                  }
                  className="jsx-chrome-btn"
                  aria-label={t`Open source doc: ${mirrorSrc}`}
                  title={t`Open source: ${mirrorSrc}`}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              );
            })()}
          {editable && canMoveUp && (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={t`Move up`}
              onClick={() => {
                try {
                  const target = resolveActionTarget('move-up');
                  if (!target) return;
                  const p = target.pos;
                  const $p = editor.state.doc.resolve(p);
                  const idx = $p.index($p.depth);
                  if (idx === 0) return;
                  const parent = $p.node($p.depth);
                  const prev = parent.child(idx - 1);
                  const from = p - prev.nodeSize;
                  const to = p + node.nodeSize;
                  const tr = editor.state.tr;
                  const cur = editor.state.doc.slice(p, p + node.nodeSize);
                  const pre = editor.state.doc.slice(from, p);
                  tr.replaceWith(from, to, cur.content.append(pre.content));
                  editor.view.dispatch(tr.scrollIntoView());
                } catch (err) {
                  if (!(err instanceof RangeError)) throw err;
                  incrementJsxMoveFailed('up');
                  console.warn(
                    JSON.stringify({
                      event: 'jsx-component-move-failed',
                      direction: 'up',
                      component: descriptor.name,
                      rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                      reason: err.message.slice(0, 500),
                    }),
                  );
                }
              }}
            >
              <ArrowUp size={12} aria-hidden="true" />
            </button>
          )}

          {editable && canMoveDown && (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={t`Move down`}
              onClick={() => {
                try {
                  const target = resolveActionTarget('move-down');
                  if (!target) return;
                  const p = target.pos;
                  const $p = editor.state.doc.resolve(p);
                  const idx = $p.index($p.depth);
                  const parent = $p.node($p.depth);
                  if (idx >= parent.childCount - 1) return;
                  const next = parent.child(idx + 1);
                  const from = p;
                  const to = p + node.nodeSize + next.nodeSize;
                  const tr = editor.state.tr;
                  const cur = editor.state.doc.slice(p, p + node.nodeSize);
                  const nxt = editor.state.doc.slice(p + node.nodeSize, to);
                  tr.replaceWith(from, to, nxt.content.append(cur.content));
                  editor.view.dispatch(tr.scrollIntoView());
                } catch (err) {
                  if (!(err instanceof RangeError)) throw err;
                  incrementJsxMoveFailed('down');
                  console.warn(
                    JSON.stringify({
                      event: 'jsx-component-move-failed',
                      direction: 'down',
                      component: descriptor.name,
                      rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                      reason: err.message.slice(0, 500),
                    }),
                  );
                }
              }}
            >
              <ArrowDown size={12} aria-hidden="true" />
            </button>
          )}
          {editable && editableSource && typeof pos === 'number' ? (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={t`Edit ${descriptor.displayName ?? descriptor.name} source`}
              data-testid="jsx-component-edit-btn"
              onPointerEnter={preloadCodePreviewEditModal}
              onFocus={preloadCodePreviewEditModal}
              onClick={() => setEditModalOpen(true)}
            >
              <Pencil size={12} aria-hidden="true" />
            </button>
          ) : null}

          {expandableChart !== null ? (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={t`Expand diagram`}
              data-testid="jsx-component-expand-btn"
              onClick={() => setDiagramLightboxOpen(true)}
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
          ) : null}

          {boardExpandable ? (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={t`Expand board`}
              data-testid="jsx-component-expand-board-btn"
              onClick={() => setBoardLightboxOpen(true)}
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
          ) : null}
          {editable &&
          !isEmbedded &&
          commentLeafText(node).length > 0 &&
          typeof pos === 'number' ? (
            <button
              type="button"
              className="jsx-chrome-btn"
              aria-label={
                commentReachesAgents
                  ? t`Comment or ask AI about this ${descriptor.displayName ?? descriptor.name}`
                  : t`Comment on this ${descriptor.displayName ?? descriptor.name}`
              }
              data-testid="jsx-component-ask-ai-btn"
              onClick={() => {
                try {
                  const target = resolveActionTarget('comment');
                  if (!target) return;
                  editor.commands.setNodeSelection(target.pos);
                } catch (err) {
                  console.warn(
                    JSON.stringify({
                      event: 'jsx-component-chrome-ask-ai-failed',
                      component: descriptor.name,
                      rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                      reason: err instanceof Error ? err.message.slice(0, 500) : String(err),
                    }),
                  );
                  return;
                }
                requestAnimationFrame(() => {
                  try {
                    emitStartComment(editor);
                  } catch (err) {
                    console.warn(
                      JSON.stringify({
                        event: 'jsx-component-chrome-ask-ai-emit-failed',
                        component: descriptor.name,
                        rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                        reason: err instanceof Error ? err.message.slice(0, 500) : String(err),
                      }),
                    );
                  }
                });
              }}
            >
              <CommentIcon size={12} aria-hidden="true" />
            </button>
          ) : null}
          {editable && (
            <button
              type="button"
              className="jsx-chrome-btn jsx-chrome-btn--delete"
              aria-label={t`Delete ${deleteDescriptorLabel}`}
              onClick={() => {
                try {
                  const target = resolveActionTarget('delete-chrome');
                  if (!target) return;
                  const dispatched = editor
                    .chain()
                    .focus()
                    .setNodeSelection(target.pos)
                    .deleteSelection()
                    .run();
                  if (!dispatched) {
                    incrementJsxChromeDeleteFailed(descriptor.name);
                    console.warn(
                      JSON.stringify({
                        event: 'jsx-component-chrome-delete-failed',
                        component: descriptor.name,
                        rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                        reason: 'chain-dispatch-returned-false',
                      }),
                    );
                  }
                } catch (err) {
                  if (!(err instanceof RangeError)) throw err;
                  incrementJsxChromeDeleteFailed(descriptor.name);
                  console.warn(
                    JSON.stringify({
                      event: 'jsx-component-chrome-delete-failed',
                      component: descriptor.name,
                      rawComponentName: String(node.attrs.componentName ?? '').slice(0, 200),
                      reason: err.message.slice(0, 500),
                    }),
                  );
                }
              }}
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          )}
          {editable && hasEditableProps && (
            <PopoverTrigger
              render={
                <button
                  type="button"
                  className="jsx-chrome-btn"
                  data-jsx-gear=""
                  aria-label={t`${settingsDescriptorLabel} properties`}
                />
              }
            >
              <Settings2 size={12} aria-hidden="true" />
            </PopoverTrigger>
          )}
        </div>

        {showPlaceholder && resolvedPlaceholder ? (
          <DescriptorPlaceholder
            ref={placeholderRef}
            label={editable ? resolvedPlaceholder.label : componentLabel}
            Icon={resolvedPlaceholder.Icon}
            onClick={editable ? openPanel : undefined}
            selected={isInnermostSelected}
          />
        ) : showSourcePlaceholder && sourcePlaceholder ? (
          <DescriptorPlaceholder
            label={sourcePlaceholder.label}
            Icon={sourcePlaceholder.Icon}
            onClick={() => setEditModalOpen(true)}
            selected={isInnermostSelected}
          />
        ) : (
          <ComponentErrorBoundary
            resetKey={resetKey}
            onError={setRenderError}
            descriptorName={descriptor.name === '*' ? 'wildcard' : descriptor.name}
            rawComponentName={(node.attrs.componentName as string) ?? ''}
          >
            <JsxComponentHostProvider value={componentHost}>
              <Comp
                {...renderProps}
                {...(expandableChart !== null
                  ? { onExpand: () => setDiagramLightboxOpen(true) }
                  : {})}
                {...(boardExpandable
                  ? { expandOpen: boardLightboxOpen, onExpandOpenChange: setBoardLightboxOpen }
                  : {})}
              >
                <NodeViewContent
                  className={jsxChildrenClassName(descriptor, node)}
                  {...(isSelfClosingLeaf ? { contentEditable: false } : {})}
                />
              </Comp>
            </JsxComponentHostProvider>
          </ComponentErrorBoundary>
        )}
        {editable &&
          descriptor.emptyChildName &&
          !(descriptor.name === 'Tabs' && node.childCount > 0) &&
          (() => {
            const addChildName = descriptor.emptyChildName;
            return (
              <button
                type="button"
                contentEditable={false}
                className={
                  node.childCount === 0 ? 'jsx-empty-child-placeholder' : 'jsx-add-child-pill'
                }
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => {
                  const childName = descriptor.emptyChildName as string;
                  insertChild(childName);
                }}
                {...{ [OPT_OUT_ATTR]: 'true' }}
              >
                <span>
                  <Trans>+ Add {addChildName}</Trans>
                </span>
              </button>
            );
          })()}
      </NodeViewWrapper>
      {expandableChart !== null ? (
        <JsxComponentHostProvider value={componentHost}>
          <MermaidLightbox
            chart={expandableChart}
            open={diagramLightboxOpen}
            onOpenChange={setDiagramLightboxOpen}
          />
        </JsxComponentHostProvider>
      ) : null}
      {editable && editableSource && typeof pos === 'number' ? (
        <LazyCodePreviewEditModal
          open={editModalOpen}
          onOpenChange={setEditModalOpen}
          renderSourcePicker={
            descriptor.name === 'MermaidFence'
              ? (setValue) => <MermaidFilePicker onText={setValue} />
              : undefined
          }
          initialValue={sourceTextShown(currentProps, editableSource.propName)}
          language={editableSource.language}
          title={t`Edit ${descriptor.displayName ?? descriptor.name} source`}
          renderPreview={(value, setValue) => {
            const Component = descriptor.Component;
            const previewProps = {
              ...renderProps,
              [editableSource.propName]: value,
              ...(descriptor.name === 'MermaidFence' && {
                className: 'border-0 bg-transparent rounded-none',
                editBinding: { canEdit: editable, commitChart: setValue },
              }),
            };

            return (
              <div className="flex h-full w-full items-center justify-center p-4">
                <Component {...previewProps} />
              </div>
            );
          }}
          onSave={(value) => {
            const target = resolveElementActionTarget('edit-source');
            if (!target) return;
            const { pos: livePos, node: curNode } = target;
            const nextAttrs = attrsWithSavedSource(curNode.attrs, editableSource.propName, value);
            if (!nextAttrs) return;
            try {
              editor.view.dispatch(editor.state.tr.setNodeMarkup(livePos, null, nextAttrs));
              markUserTyping();
            } catch (err) {
              if (!(err instanceof RangeError)) throw err;
              console.warn('[JsxComponentView] edit-save failed — position race', err);
            }
          }}
        />
      ) : null}
      {editable && hasEditableProps && isActiveDocument && (
        <PopoverContent
          anchor={showPlaceholder ? placeholderRef : undefined}
          side={showPlaceholder ? 'bottom' : 'right'}
          align={showPlaceholder ? 'center' : 'start'}
          sideOffset={showPlaceholder ? -4 : 8}
          positionerClassName="z-60"
          className={cn(
            'block w-64 p-3 overflow-y-auto subtle-scrollbar max-h-(--available-height) overscroll-contain',
            panelClosedByActivation && 'data-closed:invisible data-closed:animate-none!',
          )}
          finalFocus={() => {
            const interactedOutside = panelInteractedOutside.current;
            panelInteractedOutside.current = false;
            if (!isActiveDocumentRef.current) return false;
            if (!isSelfClosingLeaf && interactedOutside) return false;
            const view = getEditorView(editor);
            if (view && !view.isDestroyed) view.focus();
            return false;
          }}
        >
          <PopoverTitle render={<div />} className="text-xs text-muted-foreground mb-2">
            <Trans>{propPanelDescriptorLabel} Properties</Trans>
          </PopoverTitle>
          <JsxComponentHostProvider value={componentHost}>
            <PropPanel
              descriptor={descriptor}
              values={primitiveProps}
              onDismiss={() => setPopoverOpen(false)}
              focusProp={panelFocusProp}
              onChange={changeProp}
              pickUploadTarget={pickUploadTarget}
            />
          </JsxComponentHostProvider>
          <div className="mt-3 flex justify-end border-t border-border pt-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                settleFocusedProp();
                setPopoverOpen(false);
              }}
              className="h-7 px-3 text-xs"
            >
              <Trans>Done</Trans>
            </Button>
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}
