import { expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { failedToRender, noteRenderFailure } from './render-failed-sources';

test('a source is reported as failed to render only once it has been noted', () => {
  const source = '<Callout type="broken-prop">\n\nbody\n\n</Callout>';
  expect(failedToRender(source)).toBe(false);
  noteRenderFailure(source);
  expect(failedToRender(source)).toBe(true);
  expect(failedToRender(`${source}\n`)).toBe(false);
});

test('switching brain forgets the sources that failed to render', () => {
  const source = '<Callout type="other-project">\n\nbody\n\n</Callout>';
  noteRenderFailure(source);
  switchBrainScope({ brainPath: '/p/other' });
  expect(failedToRender(source)).toBe(false);
});
