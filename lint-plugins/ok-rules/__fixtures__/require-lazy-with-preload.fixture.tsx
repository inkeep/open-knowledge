import { lazy } from 'react';
import { lazy as deferred } from 'react';
import React from 'react';
import * as ReactNamespace from 'react';
import type { lazy as LazyType } from 'react';
import { lazy as schemaLazy } from 'zod';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

const load = () => import('./chunk');
lazy(load);
deferred(load);
React.lazy(load);
ReactNamespace.lazy(load);
ReactNamespace['lazy'](load);
const { lazy: destructured } = React;
destructured(load);
const alias = React.lazy;
alias(load);
export { lazy as rawLazy } from 'react';

lazyWithPreload(load);
schemaLazy(() => schema);
React.createElement('span');
ReactNamespace.createElement('span');
export type ReactLazyType = typeof LazyType;

function localLazy(lazy: (load: unknown) => unknown) {
  return lazy(load);
}
function localReact(React: { lazy(load: unknown): unknown }) {
  return React.lazy(load);
}
function localNamespace(ReactNamespace: { lazy(load: unknown): unknown }) {
  return ReactNamespace['lazy'](load);
}
const other = { lazy: (value: unknown) => value };
other.lazy(load);
const { lazy: otherLazy } = other;
otherLazy(load);

function computedKey(lazy: string) {
  React[lazy](load);
  const { [lazy]: selected } = ReactNamespace;
  return selected;
}
