import { incrementJsxRenderFailure } from '@inkeep/openknowledge-core/metrics/parse-health';
import { Trans } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { NodeViewWrapper } from '@tiptap/react';
import { Suspense, useEffect, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { Button } from '../../components/ui/base-button.tsx';
import { Popover, PopoverContent, PopoverTitle } from '../../components/ui/base-popover.tsx';
import { PropPanel } from '../components/PropPanel.tsx';
import { useEditorTakesEdits } from '../document-access';
import type { JsxComponentDescriptor } from '../registry/types.ts';
import { consumeAutoOpen } from '../slash-command/component-items.tsx';

const inlineMathDescriptor = {
  name: 'InlineMath',
  surface: 'canonical',
  hasChildren: false,
  isSelfClosing: true,
  category: 'content',
  description: 'Inline math',
  props: [
    {
      name: 'formula',
      type: 'string',
      required: true,
      autoFocus: true,
      description: 'LaTeX inline math source',
    },
  ],
} as unknown as JsxComponentDescriptor;

const KatexInlineRender = lazyWithPreload(async () => {
  const { default: katex } = await import('katex');

  function KatexInlineInner(props: { formula: string }) {
    const html = katex.renderToString(props.formula, {
      displayMode: false,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    return (
      <span
        className="math math-inline"
        // oxlint-disable-next-line react/no-danger -- KaTeX renderToString returns a strict HTML-allowlist string with no script execution; this is the documented integration path.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return { default: KatexInlineInner };
});

function EmptyInlineMathPlaceholder() {
  return (
    <span
      className="math math-inline math-placeholder math-placeholder-empty inline-flex items-center gap-1 rounded-sm border border-dashed border-muted-foreground/40 bg-muted/30 px-1.5 py-0.5 text-xs italic text-muted-foreground hover:bg-muted/60 cursor-pointer"
      data-component-type="math-inline"
    >
      f(x)
    </span>
  );
}

function InlineLoadingPlaceholder(props: { formula: string }) {
  return (
    <span className="math math-inline math-placeholder" data-component-type="math-inline">
      {props.formula}
    </span>
  );
}

export function MathInlineView({ node, selected, getPos, editor }: NodeViewProps) {
  const formula = typeof node.attrs.formula === 'string' ? node.attrs.formula : '';
  const id = typeof node.attrs.id === 'string' ? node.attrs.id : undefined;
  const editable = useEditorTakesEdits(editor);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const wasSelected = useRef(false);
  const formulaRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const isSoleSelection = selected && editor.state.selection instanceof NodeSelection;

    if (isSoleSelection && !wasSelected.current) {
      const pos = typeof getPos === 'function' ? (getPos() ?? 0) : 0;
      consumeAutoOpen(pos);
      setPopoverOpen(true);
    } else if (!isSoleSelection && wasSelected.current) {
      setPopoverOpen(false);
    }
    wasSelected.current = isSoleSelection;
  }, [selected, getPos, editor]);

  return (
    <NodeViewWrapper as="span" className={selected ? 'math-inline-selected' : undefined}>
      <Popover open={editable && popoverOpen} onOpenChange={setPopoverOpen}>
        <span
          ref={formulaRef}
          className="math-inline-trigger"
          data-component-type="math-inline"
          data-formula={formula}
          data-source-delimiter={node.attrs.sourceDelimiter}
          data-language={node.attrs.language}
          {...(id ? { id } : {})}
        >
          {formula ? (
            <ErrorBoundary
              resetKeys={[formula]}
              onError={(error, info) => {
                const err = error instanceof Error ? error : new Error(String(error));
                console.warn(
                  JSON.stringify({
                    event: 'jsx-render-failure',
                    component: 'mathInline',
                    rawComponentName: 'mathInline',
                    error: String(err),
                    stack: info.componentStack,
                  }),
                );
                incrementJsxRenderFailure('mathInline');
              }}
              fallbackRender={() => <span className="math math-inline math-error">{formula}</span>}
            >
              <Suspense fallback={<InlineLoadingPlaceholder formula={formula} />}>
                <KatexInlineRender formula={formula} />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <EmptyInlineMathPlaceholder />
          )}
        </span>
        <PopoverContent
          anchor={formulaRef}
          positionerClassName="z-[60]"
          className="block w-72 p-3"
          side="bottom"
          align="start"
          initialFocus={false}
          finalFocus={() => {
            if (editable && popoverOpen) return false;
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
            <Trans>Inline Math Properties</Trans>
          </PopoverTitle>
          <PropPanel
            descriptor={inlineMathDescriptor}
            values={{ formula }}
            onChange={(propName, value) => {
              const p = typeof getPos === 'function' ? getPos() : undefined;
              if (typeof p !== 'number') return;
              const curNode = editor.state.doc.nodeAt(p);
              if (curNode?.type.name !== 'mathInline') return;
              const tr = editor.state.tr.setNodeMarkup(p, null, {
                ...curNode.attrs,
                [propName]: value ?? '',
              });
              tr.setSelection(NodeSelection.create(tr.doc, p));
              editor.view.dispatch(tr);
            }}
            onDismiss={() => setPopoverOpen(false)}
          />
          <div className="mt-3 flex justify-end border-t border-border pt-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setPopoverOpen(false)}
              className="h-7 px-3 text-xs"
            >
              <Trans>Done</Trans>
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </NodeViewWrapper>
  );
}
