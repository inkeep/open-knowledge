import { incrementJsxRenderFailure } from '@inkeep/openknowledge-core/metrics/parse-health';
import { Trans, useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { NodeViewContent, NodeViewWrapper } from '@tiptap/react';
import { Settings2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { Button } from '../../components/ui/base-button.tsx';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '../../components/ui/base-popover.tsx';
import { PropPanel, settleFocusedProp } from '../components/PropPanel.tsx';
import { useEditorTakesEdits } from '../document-access';
import { getDescriptor } from '../registry/index.ts';
import {
  attrsWithChangedProp,
  getElementJsxAttrs,
  jsxPropsKey,
  stableHash,
} from './JsxComponentView.tsx';
import { type JsxElementTarget, type JsxTargetLoss, resolveJsxElement } from './jsx-node-target.ts';
import { usePeerRemoval, usePropUploadTargets } from './jsx-panel-subject.ts';
import { extractPrimitiveProps, resolveJsxSourceDocName } from './jsx-render-contract.ts';
import {
  normalizeDocRelativeMediaRenderProps,
  resolveWikiEmbedRenderProps,
} from './media-render-props.ts';

function subjectKeyOf(element: PmNode): string {
  return `${element.attrs.componentName}::${jsxPropsKey(element)}`;
}

export function JsxInlineView(viewProps: NodeViewProps) {
  const { node } = viewProps;
  const name = (node.attrs.componentName as string) || '';

  if (!name) {
    return (
      <NodeViewWrapper as="span" data-jsx-inline="">
        <NodeViewContent<'span'> as="span" />
      </NodeViewWrapper>
    );
  }

  return <RegisteredInlineView {...viewProps} name={name} />;
}

function RegisteredInlineView({
  node,
  selected,
  editor,
  getPos,
  extension,
  name,
}: NodeViewProps & { name: string }) {
  const { t } = useLingui();
  const descriptor = getDescriptor(name);
  const { Component } = descriptor;
  const editable = useEditorTakesEdits(editor);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const wasSelected = useRef(false);
  const panelLeftForOutside = useRef(false);
  const widgetRef = useRef<HTMLSpanElement>(null);

  const primitiveProps = extractPrimitiveProps(node.attrs, descriptor);
  const bodyText = (node.attrs.props as Record<string, unknown> | undefined)?.children;
  if (typeof bodyText === 'string' && bodyText !== '') {
    (primitiveProps as Record<string, unknown>).children = bodyText;
  }
  const renderProps =
    descriptor.name === 'WikiEmbedImage'
      ? resolveWikiEmbedRenderProps(descriptor.name, primitiveProps, primitiveProps, null, null)
      : normalizeDocRelativeMediaRenderProps(
          descriptor.name,
          primitiveProps,
          resolveJsxSourceDocName(extension.options, editor),
        );
  const resetKey = `${descriptor.name}::${stableHash(primitiveProps)}`;

  useEffect(() => {
    const sync = () => {
      const p = typeof getPos === 'function' ? getPos() : undefined;
      const sel = editor.state.selection;
      const mine = sel instanceof NodeSelection && typeof p === 'number' && sel.from === p;
      if (!mine && wasSelected.current) setPopoverOpen(false);
      wasSelected.current = mine;
    };
    editor.on('selectionUpdate', sync);
    sync();
    return () => {
      editor.off('selectionUpdate', sync);
    };
  }, [editor, getPos]);

  const showChangeNotice = (loss: JsxTargetLoss) => {
    if (editor.isDestroyed) return;
    toast.show({
      title:
        loss === 'removed' ? t`This component was removed.` : t`This component changed. Try again.`,
      tone: 'info',
    });
  };

  const resolveTarget = (): JsxElementTarget | JsxTargetLoss =>
    resolveJsxElement(editor.state.doc, getPos, node);

  const liveSubjectKey = (): string | null => {
    const target = resolveTarget();
    return typeof target === 'string' ? null : subjectKeyOf(target.node);
  };

  const panelSubjectKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const shown = popoverOpen ? liveSubjectKey() : null;
    const opened = panelSubjectKey.current;
    if (shown !== null && opened !== null && shown !== opened) {
      setPopoverOpen(false);
      showChangeNotice('changed');
      return;
    }
    panelSubjectKey.current = shown;
  });

  usePeerRemoval({ editor, getPos }, editable && popoverOpen, () => showChangeNotice('removed'));

  const setProp = (target: JsxElementTarget, propName: string, value: unknown) => {
    const elementAttrs = getElementJsxAttrs(target.node.attrs);
    if (!elementAttrs) return;
    const { selection } = editor.state;
    const isSelected = selection instanceof NodeSelection && selection.from === target.pos;
    const tr = editor.state.tr.setNodeMarkup(
      target.pos,
      null,
      attrsWithChangedProp(elementAttrs, descriptor, propName, value),
    );
    if (isSelected) tr.setSelection(NodeSelection.create(tr.doc, target.pos));
    editor.view.dispatch(tr);
    if (panelSubjectKey.current !== null) panelSubjectKey.current = liveSubjectKey();
  };

  const pickUploadTarget = usePropUploadTargets({
    editor,
    docName: () => resolveJsxSourceDocName(extension.options, editor),
    locate: resolveTarget,
    write: (propName, url) => {
      const target = resolveTarget();
      if (typeof target !== 'string') setProp(target, propName, url);
    },
  });

  const { children: _body, ...panelValues } = primitiveProps;
  const settingsDescriptorLabel = descriptor.displayName ?? name;

  return (
    <NodeViewWrapper
      as="span"
      data-jsx-inline=""
      data-component-name={name}
      contentEditable={false}
      className={cn(
        'group/inline relative inline-block max-w-full align-bottom',
        selected && 'jsx-inline-selected',
      )}
    >
      <Popover
        open={editable && popoverOpen}
        onOpenChange={(open, details) => {
          if (!open) {
            panelLeftForOutside.current =
              details.reason === 'outside-press' || details.reason === 'focus-out';
            settleFocusedProp();
          }
          if (open) {
            const target = resolveTarget();
            if (typeof target === 'string') return;
            const { selection } = editor.state;
            if (!(selection instanceof NodeSelection && selection.from === target.pos)) {
              editor.commands.setNodeSelection(target.pos);
            }
          }
          setPopoverOpen(open);
        }}
      >
        <span ref={widgetRef} data-jsx-inline-widget="">
          <ErrorBoundary
            resetKeys={[resetKey]}
            onError={(error, info) => {
              const err = error instanceof Error ? error : new Error(String(error));
              console.warn(
                JSON.stringify({
                  event: 'jsx-render-failure',
                  component: descriptor.name === '*' ? 'wildcard' : descriptor.name,
                  rawComponentName: name.slice(0, 200),
                  error: String(err),
                  stack: info.componentStack,
                }),
              );
              incrementJsxRenderFailure(descriptor.name);
            }}
            fallbackRender={() => (
              <span className="text-xs font-mono text-destructive">[{name}]</span>
            )}
          >
            <Component {...renderProps} />
          </ErrorBoundary>
        </span>
        {editable && (
          <span
            data-jsx-inline-chrome=""
            className={cn(
              'pointer-events-none absolute top-1 right-1 z-50 flex items-center rounded border border-border bg-popover px-1 py-0.5 text-muted-foreground opacity-0 transition-opacity duration-150',
              'group-hover/inline:pointer-events-auto group-hover/inline:opacity-100',
              'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 has-[:focus-visible]:transition-none',
              (selected || popoverOpen) && 'pointer-events-auto opacity-100',
            )}
          >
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
          </span>
        )}
        <PopoverContent
          anchor={editable ? undefined : widgetRef}
          positionerClassName="z-[60]"
          className="block w-72 p-3"
          side="bottom"
          align={editable ? 'end' : 'start'}
          initialFocus={false}
          data-jsx-inline-panel=""
          finalFocus={() => {
            const leftForOutside = panelLeftForOutside.current;
            panelLeftForOutside.current = false;
            if (editor.isDestroyed || (editable && popoverOpen)) return false;
            const focused = document.activeElement;
            if (
              leftForOutside &&
              focused instanceof HTMLElement &&
              focused !== document.body &&
              focused !== editor.view.dom &&
              focused.closest('[data-jsx-inline-panel]') === null
            ) {
              return false;
            }
            const p = typeof getPos === 'function' ? getPos() : undefined;
            const state = editor.state;
            if (
              typeof p !== 'number' ||
              !(state.selection instanceof NodeSelection && state.selection.from === p)
            ) {
              return false;
            }
            editor.view.dispatch(
              state.tr.setSelection(TextSelection.create(state.doc, state.selection.to)),
            );
            editor.view.focus();
            return false;
          }}
        >
          <PopoverTitle render={<div />} className="text-xs text-muted-foreground mb-2">
            <Trans>{descriptor.displayName ?? name} Properties</Trans>
          </PopoverTitle>
          <PropPanel
            descriptor={descriptor}
            values={panelValues}
            onChange={(propName, value) => {
              const target = resolveTarget();
              if (typeof target === 'string') return;
              if (subjectKeyOf(target.node) === panelSubjectKey.current) {
                setProp(target, propName, value);
              }
            }}
            pickUploadTarget={pickUploadTarget}
            onDismiss={() => setPopoverOpen(false)}
          />
          <Button
            variant="secondary"
            size="sm"
            className="mt-2 w-full"
            onClick={() => {
              settleFocusedProp();
              setPopoverOpen(false);
            }}
          >
            <Trans>Done</Trans>
          </Button>
        </PopoverContent>
      </Popover>
    </NodeViewWrapper>
  );
}
