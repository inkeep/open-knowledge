import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DocPanel } from '@/components/DocPanel';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { readSharedApiConfig } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'trip-notes' }),
}));

const SINGLE_FILE_CONFIG = { collabUrl: null, previewUrl: null, port: 0, singleFile: true };
const BRAIN_CONFIG = {
  collabUrl: null,
  previewUrl: null,
  port: 0,
  singleFile: false,
  commentsProvider: 'sqlite-comments-v1',
};

function serveConfig(body: Record<string, unknown>): void {
  stubApiRoutes({
    '/v1/brains/local/bootstrap': () => Response.json(body),
  });
}

async function renderPanelOnceConfigAnswers(): Promise<void> {
  renderWithI18n(
    <PageListProvider enabled={false}>
      <SingleFileModeProvider>
        <TooltipProvider>
          <div className="h-[32rem]">
            <DocPanel
              documentPath="trip-notes"
              isSourceMode={false}
              activeTab="outline"
              onActiveTabChange={() => {}}
            />
          </div>
        </TooltipProvider>
      </SingleFileModeProvider>
    </PageListProvider>,
  );
  await act(async () => {
    await readSharedApiConfig();
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope(getBrainScope());
});

describe('DocPanel in a local single-file window', () => {
  test('a desktop lone-file window shows its outline with no Comments tab', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
    serveConfig(SINGLE_FILE_CONFIG);

    await renderPanelOnceConfigAnswers();

    expect(readLocalSingleFileHost()).toBe('desktop');
    expect(await screen.findByRole('heading', { name: 'Outline' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Comments' })).toBeNull();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
  });

  test('a browser single-file session shows its outline with no Comments tab', async () => {
    serveConfig(SINGLE_FILE_CONFIG);

    await renderPanelOnceConfigAnswers();

    expect(readLocalSingleFileHost()).toBe('browser');
    expect(await screen.findByRole('heading', { name: 'Outline' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Comments' })).toBeNull();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
  });

  test('a browser brain session that serves comments keeps its Comments tab', async () => {
    serveConfig(BRAIN_CONFIG);

    await renderPanelOnceConfigAnswers();

    expect(readLocalSingleFileHost()).toBeNull();
    expect(await screen.findByRole('tab', { name: 'Comments' })).toBeTruthy();
  });
});
