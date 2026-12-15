import { type ComponentType, type LazyExoticComponent, lazy } from 'react';

// precedent #project-scope-as-one-unit app-wide: test harness hook for module loaders, independent of the active project.
let observeLoad = (_load: Promise<unknown>): void => {};

export function setLazyLoadObserverForTest(observe: (load: Promise<unknown>) => void): void {
  observeLoad = observe;
}

const savedForOfflineLoads = new Set<() => Promise<unknown>>();

export async function preloadSurfacesSavedForOffline(): Promise<void> {
  await Promise.allSettled([...savedForOfflineLoads].map((load) => load()));
}

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's own factory signature; the generic preserves caller-side prop inference on the returned LazyExoticComponent
export function lazyWithPreload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  options: { savedForOffline?: boolean } = {},
): LazyExoticComponent<T> & { preload(): Promise<{ default: T }> } {
  let promise: Promise<{ default: T }> | null = null;
  const load = (): Promise<{ default: T }> => {
    if (promise === null) {
      const attempt = factory();
      promise = attempt;
      attempt.catch(() => {
        promise = null;
      });
    }
    return promise;
  };
  if (options.savedForOffline === true) savedForOfflineLoads.add(load);
  const Component = lazy(() => {
    const promise = load();
    observeLoad(promise);
    return promise;
  }) as LazyExoticComponent<T> & {
    preload(): Promise<{ default: T }>;
  };
  Component.preload = load;
  return Component;
}

export interface LazyModule<T> {
  readonly load: () => Promise<T>;
  readonly loaded: () => T | undefined;
}

export function lazyModule<T>(factory: () => Promise<T>): LazyModule<T> {
  let promise: Promise<T> | null = null;
  let settled: { readonly value: T } | null = null;
  return {
    load: () => {
      if (promise === null) {
        const attempt = factory().then((value) => {
          settled = { value };
          return value;
        });
        promise = attempt;
        attempt.catch(() => {
          if (promise === attempt) promise = null;
        });
        observeLoad(attempt);
      }
      return promise;
    },
    loaded: () => settled?.value,
  };
}
