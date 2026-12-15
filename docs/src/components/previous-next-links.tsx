import { findNeighbour } from 'fumadocs-core/page-tree';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { source } from '@/lib/source';
import { cn } from '@/lib/utils';

const CARD =
  'flex items-center gap-1.5 rounded-lg border p-4 text-sm font-medium transition-colors hover:bg-fd-accent/80 hover:text-fd-accent-foreground @max-lg:col-span-full';

const CHEVRON = '-mx-1 size-4 shrink-0 rtl:rotate-180';

export function PreviousNextLinks({ url }: { readonly url: string }) {
  const { previous, next } = findNeighbour(source.pageTree, url);
  return (
    <div
      className={cn('@container grid gap-4 pb-6', previous && next ? 'grid-cols-2' : 'grid-cols-1')}
    >
      {previous ? (
        <Link href={previous.url} className={CARD}>
          <ChevronLeft aria-hidden="true" className={CHEVRON} />
          {previous.name}
          <span className="sr-only">(previous page)</span>
        </Link>
      ) : null}
      {next ? (
        <Link href={next.url} className={cn(CARD, 'flex-row-reverse text-end')}>
          <ChevronRight aria-hidden="true" className={CHEVRON} />
          {next.name}
          <span className="sr-only">(next page)</span>
        </Link>
      ) : null}
    </div>
  );
}
