import { randomUUID } from 'node:crypto';
import { isAssetRequestPath } from '@inkeep/openknowledge-core/utils/asset-href';
import type { Page } from '@playwright/test';
import {
  createWavBuffer,
  expect,
  test,
  uniqueAssetName,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

interface AssetResponseRecord {
  status: number;
  range: string | null;
  contentRange: string | null;
}

function recordAssetResponses(page: Page): AssetResponseRecord[] {
  const records: AssetResponseRecord[] = [];
  page.on('response', (response) => {
    if (!isAssetRequestPath(new URL(response.url()).pathname)) return;
    records.push({
      status: response.status(),
      range: response.request().headers().range ?? null,
      contentRange: response.headers()['content-range'] ?? null,
    });
  });
  return records;
}

interface AudioState {
  readyState: number;
  duration: number;
  seekableLength: number;
  seekableEnd: number;
  errorCode: number | null;
}

async function readAudioState(page: Page): Promise<AudioState | null> {
  return await page.evaluate(() => {
    const el = document.querySelector('audio');
    if (!el) return null;
    return {
      readyState: el.readyState,
      duration: el.duration,
      seekableLength: el.seekable.length,
      seekableEnd: el.seekable.length > 0 ? el.seekable.end(0) : 0,
      errorCode: el.error?.code ?? null,
    };
  });
}

test.describe('asset preview media seeking', () => {
  test('preview-pane audio exposes a seekable window, seeks, and is served a 206', async ({
    page,
    api,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const documentPath = `seek-${runId}`;
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, '# Seek\n');

    const wavName = uniqueAssetName('tone.wav', runId);
    const wav = createWavBuffer(12, runId);
    expect(
      await api.upload(wav, {
        kind: 'new',
        name: wavName,
        placement: 'parent_dir',
        parentDocumentPath: `${documentPath}.md`,
      }),
    ).toBe(wavName);

    const assetResponses = recordAssetResponses(page);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);

    const sidebarAsset = page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('treeitem', { name: wavName, exact: true });
    await sidebarAsset.waitFor({ state: 'visible', timeout: 15_000 });
    await sidebarAsset.click();

    await expect(page).toHaveURL(new RegExp(`#/__asset__/${wavName.replace('.', '\\.')}$`));
    await expect(page.locator('audio')).toHaveCount(1, { timeout: 15_000 });

    await expect
      .poll(async () => (await readAudioState(page))?.readyState ?? -1, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(1);

    const state = await readAudioState(page);
    expect(state?.errorCode ?? null).toBeNull();
    expect(Number.isFinite(state?.duration)).toBe(true);
    expect(state?.duration).toBeGreaterThan(10);
    expect(state?.seekableEnd).toBeGreaterThan(0);

    const seek = await page.evaluate(async (ratio) => {
      const el = document.querySelector('audio');
      if (!el) return { seeked: false, target: 0, currentTime: 0 };
      const target = el.duration * ratio;
      const seeked = new Promise<boolean>((resolve) => {
        el.addEventListener('seeked', () => resolve(true), { once: true });
        window.setTimeout(() => resolve(false), 15_000);
      });
      el.currentTime = target;
      return { seeked: await seeked, target, currentTime: el.currentTime };
    }, 0.8);

    expect(seek.seeked).toBe(true);
    expect(seek.target).toBeGreaterThan(9);
    expect(seek.currentTime).toBeGreaterThan(seek.target - 1);

    await expect
      .poll(
        () => assetResponses.filter((r) => r.status === 206 && r.contentRange !== null).length,
        {
          timeout: 10_000,
          message: `expected a 206 on the path download route; observed ${JSON.stringify(assetResponses)}`,
        },
      )
      .toBeGreaterThan(0);
  });
});
