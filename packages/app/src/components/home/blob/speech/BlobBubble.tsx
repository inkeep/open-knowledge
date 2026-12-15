import type { Ref } from 'react';

export function BlobBubble({ line, ref }: { line: string | null; ref: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-testid="home-blob-says"
      style={{ left: 0, top: 0 }}
      data-showing={line === null ? undefined : true}
      className="ok-home-blob-bubble pointer-events-none absolute z-20 w-max max-w-64 wrap-break-word rounded-2xl bg-foreground px-3 py-1.5 font-medium text-background text-xs"
    >
      {line}
    </div>
  );
}
