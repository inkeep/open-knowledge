import { lazyWithPreload } from '@/lib/lazy-with-preload';

export const LazyAddToCloudDialog = lazyWithPreload(() =>
  import('./AddToCloudDialog').then((m) => ({ default: m.AddToCloudDialog })),
);
