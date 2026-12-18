import { Suspense } from 'react';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import type { MathProps } from './default-components.tsx';

const KatexRender = lazyWithPreload(async () => {
  const { default: katex } = await import('katex');

  function KatexRenderInner(props: MathProps) {
    const html = katex.renderToString(props.formula, {
      displayMode: true,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    return (
      <div
        className="math math-display"
        data-component-type="math"
        id={props.id}
        // oxlint-disable-next-line react/no-danger -- KaTeX renderToString returns a strict HTML-allowlist string with no script execution; this is the documented integration path.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return { default: KatexRenderInner };
});

function MathPlaceholder(props: MathProps) {
  return (
    <div className="math math-placeholder" data-component-type="math" id={props.id}>
      {props.formula || ' '}
    </div>
  );
}

export function MathView({ formula = '', id }: MathProps) {
  const placeholder = <MathPlaceholder formula={formula} id={id} />;
  if (!formula) return placeholder;
  return (
    <Suspense fallback={placeholder}>
      <KatexRender formula={formula} id={id} />
    </Suspense>
  );
}
