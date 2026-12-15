import { lazyWithPreload } from '@/lib/lazy-with-preload';

export const LazyEditorApp = lazyWithPreload(() =>
  import('@/App').then((mod) => ({ default: mod.App })),
);
