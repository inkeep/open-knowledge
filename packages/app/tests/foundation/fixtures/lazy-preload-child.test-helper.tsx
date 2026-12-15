import { loadedLazyChunks } from './lazy-preload-state.test-helper';

loadedLazyChunks.push('child');

export default function LazyPreloadChild() {
  return <span>Nested lazy content</span>;
}
