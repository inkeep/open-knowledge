import { test } from 'vitest';
import { expectFeedbackMasksBackdrops } from './corner-backdrops.test-helper';
import { useCornerTestMedia } from './corner-card-rendering.test-helper';

test('dark feedback stays opaque over a document, the terminal and chat', async () => {
  const setMedia = useCornerTestMedia();
  await expectFeedbackMasksBackdrops('dark', setMedia);
});
