import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Trans } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { type TagDocEntry, tagDocEntryOf } from '@/components/command-palette-tag-search';
import {
  DialogBody,
  DialogContent,
  DialogHeader,
  Dialog as DialogRoot,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import { TAG_CLICK_EVENT, type TagClickEventDetail } from '@/editor/extensions/tag-click-plugin';
import { pushRoute } from '@/lib/app-route';
import { hashFromDocPath } from '@/lib/doc-hash';
import { listTaggedDocuments } from '@/lib/link-graph-client';
import { linkIndexBuildingWaitMs } from '@/lib/link-index-building';

type FetchState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'building' }
  | { kind: 'ready'; docs: TagDocEntry[] }
  | { kind: 'error'; message: string };

export function TagDialog() {
  const [open, setOpen] = useState(false);
  const [tag, setTag] = useState<string | null>(null);
  const [fetchState, setFetchState] = useState<FetchState>({ kind: 'idle' });
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    let retryTimer: number | undefined;
    function load(value: string, seq: number): void {
      listTaggedDocuments(value)
        .then(({ items }) => {
          if (fetchSeqRef.current !== seq) return;
          setFetchState({ kind: 'ready', docs: items.map(tagDocEntryOf) });
        })
        .catch((err) => {
          if (fetchSeqRef.current !== seq) return;
          const buildingWaitMs = linkIndexBuildingWaitMs(err);
          if (buildingWaitMs === undefined) {
            setFetchState({
              kind: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          setFetchState({ kind: 'building' });
          retryTimer = window.setTimeout(() => load(value, seq), buildingWaitMs);
        });
    }
    function onTagClick(event: Event): void {
      const detail = (event as CustomEvent<TagClickEventDetail>).detail;
      if (!detail || typeof detail.value !== 'string') return;
      window.clearTimeout(retryTimer);
      const seq = ++fetchSeqRef.current;
      setTag(detail.value);
      setOpen(true);
      setFetchState({ kind: 'loading' });
      load(detail.value, seq);
    }
    document.addEventListener(TAG_CLICK_EVENT, onTagClick);
    return () => {
      window.clearTimeout(retryTimer);
      document.removeEventListener(TAG_CLICK_EVENT, onTagClick);
    };
  }, []);

  function navigateTo(path: DocumentPath): void {
    setOpen(false);
    pushRoute(hashFromDocPath(path));
  }

  const tagName = tag ?? '';

  return (
    <DialogRoot open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>
              Documents tagged <span className="font-mono break-all">#{tagName}</span>
            </Trans>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <TagDialogBody fetchState={fetchState} tag={tag ?? ''} onSelectDoc={navigateTo} />
        </DialogBody>
      </DialogContent>
    </DialogRoot>
  );
}

interface TagDialogBodyProps {
  fetchState: FetchState;
  tag: string;
  onSelectDoc: (path: DocumentPath) => void;
}

export function TagDialogBody({ fetchState, tag, onSelectDoc }: TagDialogBodyProps) {
  if (fetchState.kind === 'idle' || fetchState.kind === 'loading') {
    return (
      <p className="text-muted-foreground text-sm" data-testid="tag-dialog-loading">
        <Trans>Loading</Trans>
      </p>
    );
  }
  if (fetchState.kind === 'building') {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-muted-foreground text-sm"
        data-testid="tag-dialog-building"
      >
        <Spinner aria-hidden="true" className="size-3.5" />
        <Trans>Preparing links</Trans>
      </p>
    );
  }
  if (fetchState.kind === 'error') {
    return (
      <p className="text-destructive text-sm" data-testid="tag-dialog-error">
        {fetchState.message}
      </p>
    );
  }
  if (fetchState.docs.length === 0) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="tag-dialog-empty">
        <Trans>
          Only the current document uses <span className="font-mono">#{tag}</span>.
        </Trans>
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-1" data-testid="tag-dialog-list">
      {fetchState.docs.map((doc) => {
        const matches = doc.matchingTags;
        return (
          <li key={doc.documentPath}>
            <button
              type="button"
              className="w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              onClick={() => onSelectDoc(doc.path)}
              data-testid="tag-dialog-row"
            >
              <span className="block truncate font-medium">{doc.title}</span>
              {doc.documentPath !== doc.title ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {doc.documentPath}
                </span>
              ) : null}
              {matches.length > 0 ? (
                <span
                  className="mt-1 flex flex-wrap items-center gap-1"
                  data-testid="tag-dialog-row-matches"
                >
                  {matches.map((m) => (
                    <span
                      key={m}
                      data-testid="tag-dialog-row-match"
                      data-tag={m}
                      className="tag pointer-events-none text-xs"
                    >
                      #{m}
                    </span>
                  ))}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
