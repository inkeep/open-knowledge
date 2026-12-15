import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { pushHashWithoutNavigation, replaceHashWithoutNavigation } from './doc-hash';
import {
  clearUnresolvedPageAddress,
  markPageAddressNotFound,
  useUnresolvedPageAddress,
} from './unresolved-page-address';

const startUrl = window.location.href;

beforeEach(() => {
  window.history.replaceState(null, '', '#/roadmap');
});

afterEach(() => {
  cleanup();
  clearUnresolvedPageAddress();
  window.history.replaceState(null, '', startUrl);
});

function notFoundView() {
  const view = renderHook(() => useUnresolvedPageAddress());
  act(() => markPageAddressNotFound(window.location.hash));
  expect(view.result.current).toBe('not-found');
  return view;
}

test('opening a page from the sidebar after a near-miss address leaves Page not found', () => {
  const view = notFoundView();
  act(() => pushHashWithoutNavigation('#/Roadmap', 'permanent'));
  expect(window.location.hash).toBe('#/Roadmap');
  expect(view.result.current).toBeNull();
});

test('an app address replacement after a near-miss address leaves Page not found', () => {
  const view = notFoundView();
  act(() => replaceHashWithoutNavigation('#/Roadmap', 'preview'));
  expect(view.result.current).toBeNull();
});
