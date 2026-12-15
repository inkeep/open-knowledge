import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { HtmlPreview, isPreviewHeightMessage } from './html-preview';

test('server renders a separate sandboxed preview document', () => {
  const id = 'a'.repeat(64);
  const html = renderToStaticMarkup(createElement(HtmlPreview, { id }));

  expect(html).toContain('<iframe');
  expect(html).toContain(`src="/html-preview/${id}"`);
  expect(html).toContain('sandbox="allow-scripts"');
  expect(html).not.toMatch(/\bsrcdoc=/i);
});

test('accepts height messages only from the current opaque preview frame', () => {
  const frame = {} as Window;
  const otherWindow = {} as Window;
  const message = {
    data: { type: 'ok-preview-height', height: 400 },
    source: frame,
    origin: 'null',
  };

  expect(isPreviewHeightMessage(message, frame)).toBe(true);
  expect(isPreviewHeightMessage({ ...message, source: otherWindow }, frame)).toBe(false);
  expect(isPreviewHeightMessage({ ...message, origin: 'https://openknowledge.ai' }, frame)).toBe(
    false,
  );
  expect(isPreviewHeightMessage({ ...message, source: null }, null)).toBe(false);
});
