import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { WikiLinkEmbedImageView } from './WikiLinkEmbedImageView';

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

afterEach(() => {
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a desktop window showing a local brain addresses a wiki image embed on its server origin', () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:54321',
    name: 'notes',
    folder: '/Users/someone/notes',
  });

  renderWithI18n(<WikiLinkEmbedImageView src="/attachments/photo.png" alt="Photo" />);

  expect(document.querySelector('img')?.getAttribute('src')).toBe(
    `http://127.0.0.1:54321/attachments/photo.png?openknowledge-brain-id=${BRAIN_ID}`,
  );
});
