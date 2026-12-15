import { STATUS_GLYPH } from '@inkeep/openknowledge-core/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import OkIcon from './ok.svg?react';

test('the brand icon and the background status glyph draw the same bubble and chevron', () => {
  const paths = [...renderToStaticMarkup(<OkIcon />).matchAll(/<path d="([^"]+)"/g)].map(
    (match) => match[1],
  );
  expect(paths).toHaveLength(4);
  expect(`${paths[0]}${paths[1]}`).toBe(STATUS_GLYPH.bubble);
  expect(`${paths[2]}${paths[3]}`).toBe(STATUS_GLYPH.chevron);
});
