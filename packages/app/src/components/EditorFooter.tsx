import { Plural, useLingui } from '@lingui/react/macro';
import { ChevronUp, Sparkles } from 'lucide-react';
import { Suspense } from 'react';
import { Button } from '@/components/ui/base-button';
import type { DocumentStats } from '@/lib/document-stats';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { useDocumentSkill } from '@/lib/studio-doc-views';
import { cn } from '@/lib/utils';
import { NotInSidebarIndicator } from './NotInSidebarIndicator';

const SkillOriginInline = lazyWithPreload(async () => ({
  default: (await import('./SkillOriginInline')).SkillOriginInline,
}));

function EditorDocumentNotices({ documentPath }: { documentPath: string }) {
  const skill = useDocumentSkill(documentPath);
  return skill === null ? (
    <NotInSidebarIndicator entry={{ kind: 'document', documentPath }} />
  ) : (
    <Suspense fallback={null}>
      <SkillOriginInline
        key={documentPath}
        scope={skill.scope}
        name={skill.name}
        path={skill.scope === 'project' ? documentPath : undefined}
      />
    </Suspense>
  );
}

interface EditorFooterProps {
  stats: DocumentStats;
  selectionStats?: DocumentStats | null;
  showStats?: boolean;
  statsWithheld?: boolean;
  composerBadge?: { onReopen: () => void } | null;
  noticePath?: string;
}

export function EditorFooter({
  stats,
  selectionStats,
  showStats = true,
  statsWithheld = false,
  composerBadge,
  noticePath,
}: EditorFooterProps) {
  const { t } = useLingui();
  if (!showStats && composerBadge == null && noticePath === undefined) return null;
  const statsShown = showStats && !statsWithheld;
  const active = selectionStats ?? stats;
  const isSelection = selectionStats != null;
  const { words, chars, tokens } = active;
  return (
    <section
      aria-label={
        !statsShown
          ? t`Editor status bar`
          : isSelection
            ? t`Selection statistics`
            : t`Document statistics`
      }
      className={cn(
        'relative grid h-6 shrink-0 grid-rows-1 items-center gap-x-2 bg-background px-3 text-2xs text-muted-foreground before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-2 before:bg-linear-to-t before:from-background before:to-transparent',
        composerBadge
          ? 'grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]'
          : 'grid-cols-[minmax(0,1fr)_minmax(0,auto)]',
        !showStats && !composerBadge && 'has-[>:only-child:empty]:hidden',
      )}
    >
      {noticePath === undefined ? null : (
        <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 overflow-x-auto scrollbar-none">
          <EditorDocumentNotices documentPath={noticePath} />
        </div>
      )}
      {composerBadge ? (
        <Button
          type="button"
          variant="outline"
          onClick={composerBadge.onReopen}
          data-testid="ask-ai-reopen-badge"
          className="col-start-2 row-start-1 z-10 h-auto gap-1 self-end rounded-md rounded-b-none bg-card px-2.5 py-0.5 text-2xs font-normal text-muted-foreground shadow-sm hover:text-foreground active:not-aria-[haspopup]:translate-y-0"
        >
          <Sparkles className="size-3" aria-hidden />
          {t`Ask AI`}
          <ChevronUp className="size-3" aria-hidden />
        </Button>
      ) : null}
      {statsShown ? (
        <span
          className={cn(
            'row-start-1 flex max-w-full items-center gap-3 overflow-x-auto whitespace-nowrap scrollbar-none justify-self-end',
            composerBadge ? 'col-start-3' : 'col-start-2',
          )}
        >
          {isSelection ? (
            <span
              className="font-medium text-foreground/70"
              data-testid="editor-footer-selected-label"
            >
              {t`Selected`}
            </span>
          ) : null}
          <span>
            <span className="tabular-nums">{active.words.toLocaleString()}</span>{' '}
            <Plural value={words} one="word" other="words" />
          </span>
          <span>
            <span className="tabular-nums">{active.chars.toLocaleString()}</span>{' '}
            <Plural value={chars} one="char" other="chars" />
          </span>
          <span>
            {active.tokens > 0 ? <span>~</span> : ''}
            <span className="tabular-nums">{active.tokens.toLocaleString()}</span>{' '}
            <Plural value={tokens} one="token" other="tokens" />
          </span>
        </span>
      ) : null}
    </section>
  );
}
