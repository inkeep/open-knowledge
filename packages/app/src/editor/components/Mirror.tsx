import { Trans } from '@lingui/react/macro';
import { Copy, FolderOpen, Link2, Link2Off } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useOptionalPageList } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { imageElementProps } from '../extensions/bare-html-image-decoration.tsx';
import { authoredText } from '../utils/authored-text.ts';
import { Image, type ImageProps } from './Image.tsx';
import { useEmbeddingDocumentTakesEdits, useJsxComponentHost } from './jsx-host-context.tsx';
import { LIVE_DOC_POOL_MAX } from './live-doc-pool.ts';
import { mirrorSourcePath } from './mirror-source-pages.ts';
import { useMirrorSource } from './use-mirror-source.ts';

interface MirrorProps {
  src?: unknown;
  name?: unknown;
}

function StatusFrame(props: { tone: 'placeholder' | 'error'; children: React.ReactNode }) {
  const toneClass =
    props.tone === 'error'
      ? 'border-destructive/40 text-destructive'
      : 'border-border text-muted-foreground';
  return (
    <div
      className={`ok-mirror-state flex items-start gap-2 rounded-md border border-dashed px-3 py-2 text-sm ${toneClass}`}
      contentEditable={false}
    >
      {props.tone === 'error' ? (
        <Link2Off className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      ) : (
        <Link2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">{props.children}</div>
    </div>
  );
}

function ChooseSourceButton({
  className,
  nameMissing,
}: {
  className?: string;
  nameMissing?: boolean;
}) {
  const openProperties = useJsxComponentHost()?.openProperties ?? null;
  if (openProperties === null) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={className}
      onClick={() => openProperties(nameMissing ? 'name' : undefined)}
    >
      <FolderOpen className="size-3.5" aria-hidden="true" />
      {nameMissing ? <Trans>Choose a name</Trans> : <Trans>Choose a source</Trans>}
    </Button>
  );
}

function SourceNotChosen({ src }: { src: string }) {
  return (
    <div
      className="ok-mirror-state flex min-h-16 w-full flex-col items-center justify-center gap-3 rounded-md border border-dashed border-border/60 bg-muted/10 px-3 py-6 text-sm text-muted-foreground"
      contentEditable={false}
    >
      <span>
        {src ? (
          <Trans>
            No Mirror Source name selected for <code>{src}</code>
          </Trans>
        ) : (
          <Trans>No source selected</Trans>
        )}
      </span>
      <ChooseSourceButton nameMissing={src !== ''} />
    </div>
  );
}

interface MirroredImage {
  readonly key: string;
  readonly host: HTMLElement;
  readonly props: ImageProps;
}

function imagePropsKey(props: ImageProps): string {
  return JSON.stringify(props);
}

function MirroredContent({ html }: { html: string }) {
  const content = useRef<HTMLDivElement>(null);
  const placed = useRef<readonly MirroredImage[]>([]);
  const renderedHtml = useRef<string | null>(null);
  const createdImages = useRef(0);
  const [images, setImages] = useState<readonly MirroredImage[]>([]);
  useLayoutEffect(() => {
    const element = content.current;
    if (element === null || renderedHtml.current === html) return;
    renderedHtml.current = html;
    const template = document.createElement('template');
    template.innerHTML = html;
    const found = [...template.content.querySelectorAll('img[src]')].map((image) => {
      const host = document.createElement('span');
      image.replaceWith(host);
      return { host, props: imageElementProps(image) };
    });
    element.replaceChildren(...template.content.childNodes);
    const reusable = new Map<string, MirroredImage[]>();
    for (const image of placed.current) {
      const key = imagePropsKey(image.props);
      reusable.set(key, [...(reusable.get(key) ?? []), image]);
    }
    const next = found.map(({ host, props }): MirroredImage => {
      const kept = reusable.get(imagePropsKey(props))?.shift();
      if (kept !== undefined) {
        host.replaceWith(kept.host);
        return kept;
      }
      createdImages.current += 1;
      return { key: String(createdImages.current), host, props };
    });
    placed.current = next;
    setImages(next);
  }, [html]);
  return (
    <>
      <div ref={content} />
      {images.map(({ key, host, props }) => createPortal(<Image {...props} />, host, key))}
    </>
  );
}

export function Mirror(props: MirrorProps) {
  const src = authoredText(props.src);
  const name = authoredText(props.name);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pageList = useOptionalPageList();
  const sourcePath = mirrorSourcePath(src, pageList?.pages) ?? src;
  const status = useMirrorSource(sourcePath, name, loadAttempt);
  const takesEdits = useEmbeddingDocumentTakesEdits();

  if (status.kind === 'empty-props') {
    return <SourceNotChosen src={src} />;
  }

  if (status.kind === 'loading') {
    const mirrorRef = src && name ? `${src}#${name}` : '';
    return (
      <StatusFrame tone="placeholder">
        <Trans>
          Mirror loading <code>{mirrorRef}</code>
        </Trans>
      </StatusFrame>
    );
  }

  if (status.kind === 'source-removed') {
    return (
      <StatusFrame tone="error">
        <Trans>
          <span className="font-medium">Mirror source removed.</span> The doc <code>{src}</code> is
          no longer available.
        </Trans>
        <ChooseSourceButton className="mt-2 flex" />
      </StatusFrame>
    );
  }

  if (status.kind === 'at-capacity') {
    const limit = LIVE_DOC_POOL_MAX;
    return (
      <StatusFrame tone="error">
        <Trans>
          <span className="font-medium">Too many boards and mirrors are showing at once.</span> This
          mirror of <code>{src}</code> was not loaded. Across your open documents, boards and
          mirrors can load from up to {limit} different files.
        </Trans>
        <div className="mt-1">
          {takesEdits ? (
            <Trans>
              Close other documents that show them, or remove some from this document, then try
              again.
            </Trans>
          ) : (
            <Trans>Close other documents that show them, then try again.</Trans>
          )}
        </div>
        <div className="mt-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="border-destructive/40 text-destructive hover:text-destructive"
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            <Trans>Try again</Trans>
          </Button>
        </div>
      </StatusFrame>
    );
  }

  if (status.kind === 'name-not-found') {
    const mirrorSourceTag = `<MirrorSource name="${name}">`;
    return (
      <StatusFrame tone="error">
        <Trans>
          <span className="font-medium">Mirror name not found.</span> No{' '}
          <code>{mirrorSourceTag}</code> exists in <code>{src}</code>.
        </Trans>
        <ChooseSourceButton className="mt-2 flex" />
      </StatusFrame>
    );
  }

  return (
    <div
      className='ok-mirror-resolved relative -mx-3 prose-no-margin rounded-md border border-dashed border-transparent px-3 py-2 transition-colors [.jsx-component-wrapper:hover_&]:border-border/40 [.jsx-component-wrapper[data-selected="true"]_&]:border-border/40'
      data-mirror-src={src}
      data-mirror-name={name}
      contentEditable={false}
    >
      <div
        className='ok-mirror-badge pointer-events-none absolute -top-2.5 left-2 flex items-center gap-1 rounded-md bg-background px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity [.jsx-component-wrapper:hover_&]:opacity-100 [.jsx-component-wrapper[data-selected="true"]_&]:opacity-100'
        aria-hidden="true"
      >
        <Copy className="size-3" aria-hidden="true" />
        <span>
          <Trans>
            Mirror of <code className="font-mono">{src}</code>
          </Trans>
        </span>
      </div>
      <MirroredContent html={status.html} />
    </div>
  );
}
