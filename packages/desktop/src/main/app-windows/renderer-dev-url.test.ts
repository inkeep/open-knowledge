import { expect, test } from 'vitest';
import { resolveRendererDevUrl as rendererDevUrl } from './renderer-dev-url.ts';

const devUrl = 'http://127.0.0.1:5174';

test('packaged builds ignore the renderer development URL', () => {
  expect(rendererDevUrl(true, { ELECTRON_RENDERER_URL: devUrl })).toBeNull();
});

test('unpackaged builds use the configured renderer development URL', () => {
  expect(rendererDevUrl(false, { ELECTRON_RENDERER_URL: devUrl })).toBe(devUrl);
});

test('unpackaged builds without a development URL use the local renderer', () => {
  expect(rendererDevUrl(false, {})).toBeNull();
});
