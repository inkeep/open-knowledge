import { Trans } from '@lingui/react/macro';
import { FileDiff } from '@pierre/diffs/react';
import type * as React from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import type { PreparedSourceDiff } from '@/lib/diff-presentation/protocol';
import { okPierreTheme } from '@/lib/pierre-theme';

const GLYPH_STYLE_ATTR = 'data-ok-glyph-override';
const GUTTER_ROW_SELECTOR = '[data-gutter] > [data-line-type]';
const CONTENT_ROW_SELECTOR = '[data-content] > [data-line-type]';
function hideGutterFromAssistiveTech(node: HTMLElement): void {
  const root = node.shadowRoot;
  if (!root) return;

  if (!root.querySelector(`[${GLYPH_STYLE_ATTR}]`)) {
    const style = document.createElement('style');
    style.setAttribute(GLYPH_STYLE_ATTR, '');
    style.textContent = '[data-content] [data-line]::before { color: var(--diffs-fg); }';
    root.appendChild(style);
  }

  const gutterRows = root.querySelectorAll(GUTTER_ROW_SELECTOR);
  for (const el of gutterRows) {
    if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
  }
  if (gutterRows.length === 0 && root.querySelector(CONTENT_ROW_SELECTOR) !== null) {
    console.warn(
      '[activity-panel-diff] aria-hidden: content rows rendered but no [data-gutter] > [data-line-type] rows — Pierre DOM contract may have changed',
    );
  }
}

export function ActivityPanelDiffView({
  diff,
  onRenderFailure,
  unchangedLabel,
}: {
  diff: PreparedSourceDiff;
  onRenderFailure: () => void;
  unchangedLabel?: React.ReactNode;
}): React.JSX.Element {
  if (diff.stat.additions === 0 && diff.stat.deletions === 0) {
    return (
      <div className="activity-panel-diff">
        <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground italic">
          {unchangedLabel ?? <Trans>No changes</Trans>}
        </p>
        <pre className="whitespace-pre-wrap px-4 py-3 font-mono text-xs text-foreground/90">
          {diff.fileDiff.additionLines.join('')}
        </pre>
      </div>
    );
  }
  return (
    <div className="activity-panel-diff">
      <ErrorBoundary
        resetKeys={[diff]}
        fallback={null}
        onError={(error) => {
          console.error('[activity-panel-diff] Pierre render failed', {
            beforeLength: diff.beforeLength,
            afterLength: diff.afterLength,
            beforeLineCount: diff.fileDiff.deletionLines.length,
            afterLineCount: diff.fileDiff.additionLines.length,
            error,
          });
          onRenderFailure();
        }}
      >
        <FileDiff
          fileDiff={diff.fileDiff}
          className="pierre-diff"
          options={{
            diffStyle: 'unified',
            overflow: 'wrap',
            lineDiffType: 'none',
            theme: okPierreTheme(),
            disableFileHeader: true,
            diffIndicators: 'classic',
            onPostRender: hideGutterFromAssistiveTech,
          }}
        />
      </ErrorBoundary>
    </div>
  );
}
