import { type ComponentProps, type ReactNode, useEffect, useState } from 'react';
import type { ThreadView } from '@/components/acp/ThreadView';
import { lazyModule } from '@/lib/lazy-with-preload';

const threadViewModule = lazyModule(() =>
  import('@/components/acp/ThreadView').then((mod) => mod.ThreadView),
);

export function preloadThreadView(): void {
  threadViewModule.load().catch(() => {});
}

export function ChatThreadView({
  loading,
  ...props
}: ComponentProps<typeof ThreadView> & { readonly loading: ReactNode }) {
  const [View, setView] = useState(threadViewModule.loaded);
  const [failure, setFailure] = useState<{ readonly error: unknown } | null>(null);
  useEffect(() => {
    if (View !== undefined) return;
    let current = true;
    threadViewModule.load().then(
      (loaded) => {
        if (current) setView(() => loaded);
      },
      (error: unknown) => {
        if (current) setFailure({ error });
      },
    );
    return () => {
      current = false;
    };
  }, [View]);
  if (failure !== null) throw failure.error;
  return View === undefined ? loading : <View {...props} />;
}
