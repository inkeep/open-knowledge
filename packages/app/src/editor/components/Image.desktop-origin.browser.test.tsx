import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Image } from './Image';

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

let currentPageList: PageList | null = null;

vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  useOptionalPageList: () => currentPageList,
}));

afterEach(() => {
  currentPageList = null;
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

function showLocalBrain(server: string): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server,
    name: 'notes',
    folder: '/Users/someone/notes',
  });
}

test('a desktop window showing a local brain requests every srcset candidate on its server origin, not file://', () => {
  showLocalBrain('http://127.0.0.1:52001');
  currentPageList = pageListDouble({
    assetPaths: new Set(['assets/cat.png', 'assets/cat@2x.png']),
  });

  renderWithI18n(<Image src="/assets/cat.png" srcset="/assets/cat@2x.png 2x" alt="" />);

  expect(screen.getByTestId('image-slot').querySelector('img')?.getAttribute('srcset')).toBe(
    `http://127.0.0.1:52001/assets/cat@2x.png?openknowledge-brain-id=${BRAIN_ID} 2x`,
  );
});

expectPageListDoublesToConform('useOptionalPageList');
