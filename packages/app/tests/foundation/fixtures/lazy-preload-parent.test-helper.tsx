import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { loadedLazyChunks } from './lazy-preload-state.test-helper';

const Child = lazyWithPreload(() => import('./lazy-preload-child.test-helper'));
loadedLazyChunks.push('parent');

export default function LazyPreloadParent() {
  return <Child />;
}
