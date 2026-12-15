import type {
  AssetStore,
  OneShotAssetSource,
  RestartableAssetSource,
} from '../storage/providers.ts';
import { putAssetWithSuffixWalk } from './assets.ts';

declare const store: AssetStore;
declare const restartable: RestartableAssetSource;
declare const oneShot: OneShotAssetSource;

void putAssetWithSuffixWalk(store, 'docs', 'photo.png', restartable);

// @ts-expect-error -- a one-shot source cannot be re-read, so it can never walk collision suffixes.
void putAssetWithSuffixWalk(store, 'docs', 'photo.png', oneShot);
