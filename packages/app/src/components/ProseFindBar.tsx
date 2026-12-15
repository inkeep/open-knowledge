// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Input } from '@/components/ui/input';
import { DIAGNOSTIC_PAGE } from '@/lib/local-diagnostics/page-lifecycle';
import { mark } from '@/lib/perf/mark';

const HIGHLIGHT_ALL = 'ok-find';
const HIGHLIGHT_ACTIVE = 'ok-find-active';

function lowerCaseEnds(text: string): { starts: number[]; ends: number[] } {
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const char of text) {
    for (let unit = 0; unit < char.toLowerCase().length; unit += 1) {
      starts.push(index);
      ends.push(index + char.length);
    }
    index += char.length;
  }
  return { starts, ends };
}

function collectMatchRanges(
  root: HTMLElement,
  query: string,
): { ranges: Range[]; textLength: number } {
  const needle = query.toLowerCase();
  const ranges: Range[] = [];
  let textLength = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    textLength += text.length;
    const lower = text.toLowerCase();
    let idx = lower.indexOf(needle);
    if (idx < 0) continue;
    const { starts, ends } = lowerCaseEnds(text);
    while (idx >= 0) {
      const range = document.createRange();
      range.setStart(node, starts[idx]);
      range.setEnd(node, ends[idx + needle.length - 1]);
      ranges.push(range);
      idx = lower.indexOf(needle, idx + needle.length);
    }
  }
  return { ranges, textLength };
}

export function ProseFindBar({
  containerRef,
  onClose,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Range[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: containerRef is a stable ref
  useEffect(() => {
    const root = containerRef.current;
    const highlights = CSS.highlights;
    if (!root || highlights === undefined) return;
    const needle = query.trim();
    const startTime = performance.now();
    const { ranges, textLength } =
      needle === '' ? { ranges: [], textLength: 0 } : collectMatchRanges(root, needle);
    if (needle !== '')
      mark(
        'ok/find/query',
        {
          source: 'viewer',
          page: DIAGNOSTIC_PAGE,
          queryLength: needle.length,
          matches: ranges.length,
          textLength,
        },
        { startTime },
      );
    setMatches(ranges);
    setActive(0);
    highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
    return () => {
      highlights.delete(HIGHLIGHT_ALL);
      highlights.delete(HIGHLIGHT_ACTIVE);
    };
  }, [query]);

  useEffect(() => {
    const highlights = CSS.highlights;
    if (highlights === undefined) return;
    const current = matches[active];
    if (current === undefined) {
      highlights.delete(HIGHLIGHT_ACTIVE);
      return;
    }
    highlights.set(HIGHLIGHT_ACTIVE, new Highlight(current));
    const el = current.startContainer.parentElement;
    el?.scrollIntoView({ block: 'nearest' });
  }, [matches, active]);

  const step = (dir: 1 | -1) => {
    if (matches.length === 0) return;
    setActive((a) => (a + dir + matches.length) % matches.length);
  };

  return (
    <div className="absolute top-2 right-4 z-10 flex items-center gap-1 rounded-md border bg-popover p-1 shadow-md">
      <Input
        ref={inputRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t`Find`}
        aria-label={t`Find in file`}
        className="h-7 w-44"
        onKeyDown={(e) => {
          if (e.key === 'Enter') step(e.shiftKey ? -1 : 1);
          if (e.key === 'Escape') onClose();
        }}
      />
      <span className="min-w-10 text-center text-muted-foreground text-xs tabular-nums">
        {query.trim() === '' ? null : matches.length === 0 ? (
          <span>
            <Trans>0/0</Trans>
          </span>
        ) : (
          `${active + 1}/${matches.length}`
        )}
      </span>
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={() => step(-1)}
        aria-label={t`Previous match`}
      >
        <ChevronUp className="size-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={() => step(1)}
        aria-label={t`Next match`}
      >
        <ChevronDown className="size-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={onClose}
        aria-label={t`Close find`}
      >
        <X className="size-4" aria-hidden />
      </Button>
    </div>
  );
}
