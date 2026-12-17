import { randomUUID } from 'node:crypto';
import type { Frame, Locator, Page } from '@playwright/test';
import { type ApiHelpers, expect, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const YOUTUBE_ID = 'dQw4w9WgXcQ';
const LOOM_ID = 'abc123def456ghi789jk';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const VIMEO_OEMBED_RESPONSE = {
  type: 'video',
  version: '1.0',
  provider_name: 'Vimeo',
  title: 'The Mountain',
  width: 400,
  height: 225,
  video_id: 22439234,
  html: '<iframe src="https://player.vimeo.com/video/22439234?app_id=122963" width="400" height="225" frameborder="0" allow="autoplay; fullscreen; picture-in-picture; clipboard-write; encrypted-media; web-share" referrerpolicy="strict-origin-when-cross-origin" title="The Mountain"></iframe>',
};
const VIMEO_PLAYER_PAGE = `<!doctype html><title>Vimeo player</title><script>
window.playerCommands = [];
addEventListener('message', (event) => {
  window.playerCommands.push(typeof event.data === 'string' ? JSON.parse(event.data) : event.data);
});
parent.postMessage(JSON.stringify({ event: 'ready' }), '*');
</script>`;
const BLANK_PAGE = '<!doctype html><title>Embedded player</title>';

interface PlayerCommand {
  readonly method?: string;
  readonly value?: unknown;
}

async function stubVideoNetwork(page: Page): Promise<URLSearchParams[]> {
  const oEmbedRequests: URLSearchParams[] = [];
  await page.route(
    (url) => url.protocol.startsWith('http') && !LOCAL_HOSTS.has(url.hostname),
    (route) => route.abort(),
  );
  await page.route(/^https:\/\/vimeo\.com\/api\/oembed\.json\?/, async (route) => {
    oEmbedRequests.push(new URL(route.request().url()).searchParams);
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: VIMEO_OEMBED_RESPONSE,
    });
  });
  await page.route(/^https:\/\/player\.vimeo\.com\/video\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: VIMEO_PLAYER_PAGE }),
  );
  await page.route(/^https:\/\/i\.ytimg\.com\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: ONE_PIXEL_PNG }),
  );
  await page.route(/^https:\/\/www\.(youtube|youtube-nocookie|loom)\.com\/embed\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: BLANK_PAGE }),
  );
  return oEmbedRequests;
}

async function openDoc(page: Page, api: ApiHelpers, blocks: readonly string[]): Promise<string> {
  const documentPath = `video-embeds-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: `# Videos\n\n${blocks.join('\n\n')}\n` }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.waitForSelector(EDITOR);
  return documentPath;
}

function backgroundImage(locator: Locator): Promise<string> {
  return locator.evaluate((element) => (element as HTMLElement).style.backgroundImage);
}

async function playerCommands(iframe: Locator): Promise<PlayerCommand[]> {
  const frame: Frame | null = (await (await iframe.elementHandle())?.contentFrame()) ?? null;
  if (frame === null) return [];
  return frame.evaluate(
    () => (window as unknown as { playerCommands?: PlayerCommand[] }).playerCommands ?? [],
  );
}

async function volumes(iframe: Locator): Promise<unknown[]> {
  return (await playerCommands(iframe))
    .filter((command) => command.method === 'setVolume')
    .map((command) => command.value);
}

test.describe('video embeds in the editor', () => {
  test('a YouTube link shows a facade, and its player gets the descriptor options', async ({
    page,
    api,
  }) => {
    await stubVideoNetwork(page);
    await openDoc(page, api, [
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}&t=42" title="Options clip" controls={false} loop playsinline muted />`,
      `<video src="https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}" title="Private clip" />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" title="Eager clip" autoplay muted />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" title="Autoplay clip" autoplay />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" title="Sized clip" width={400} height={300} />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" title="Wide clip" width={400} />`,
      `<video src="https://www.youtube.com/watch?v=${YOUTUBE_ID}" title="Poster clip" poster="/custom-thumb.jpg" />`,
      '<video src="https://youtu.be/short" title="Short link" />',
    ]);
    const facade = (title: string) =>
      page.locator(`${EDITOR} article.yt-lite[data-title="${title}"]`);

    await expect(page.locator(`${EDITOR} article.yt-lite`)).toHaveCount(8);
    await expect(facade('YouTube video player')).toHaveCount(1);
    expect(await backgroundImage(facade('YouTube video player'))).toContain(
      `i.ytimg.com/vi/${YOUTUBE_ID}/`,
    );
    await expect(facade('YouTube video player').locator('iframe')).toHaveCount(0);

    await facade('Options clip').click();
    const options = facade('Options clip').locator('iframe');
    await expect(options).toHaveAttribute('src', /www\.youtube\.com\/embed\/dQw4w9WgXcQ/);
    const optionsSrc = (await options.getAttribute('src')) ?? '';
    for (const param of [
      'start=42',
      'controls=0',
      'loop=1',
      `playlist=${YOUTUBE_ID}`,
      'playsinline=1',
      'mute=1',
    ]) {
      expect(optionsSrc, `the player URL carries ${param}`).toContain(param);
    }
    await expect(options).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    await expect(options).toHaveAttribute('allow', /autoplay/);
    await expect(options).toHaveAttribute('allowfullscreen', '');

    await facade('Private clip').click();
    await expect(facade('Private clip').locator('iframe')).toHaveAttribute(
      'src',
      /www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/,
    );

    const eager = facade('Eager clip').locator('iframe');
    await expect(eager).toHaveAttribute('src', /autoplay=1/);
    await expect(eager).toHaveAttribute('src', /mute=1/);
    await expect(facade('Autoplay clip').locator('iframe')).toHaveCount(0);

    const sized = facade('Sized clip');
    expect(await sized.evaluate((element) => (element as HTMLElement).style.aspectRatio)).toBe(
      '400 / 300',
    );
    expect(
      await sized.evaluate((element) =>
        (element as HTMLElement).style.getPropertyValue('--aspect-ratio'),
      ),
    ).toBe('75%');
    await expect(sized.locator('xpath=..')).toHaveCSS('width', '400px');
    expect(
      await facade('Wide clip').evaluate((element) => (element as HTMLElement).style.aspectRatio),
    ).toBe('');
    await expect(facade('Wide clip').locator('xpath=..')).toHaveCSS('width', '400px');

    const posterBackground = await backgroundImage(facade('Poster clip'));
    expect(posterBackground).toContain('custom-thumb.jpg');
    expect(posterBackground).not.toContain('i.ytimg.com');

    await expect(
      page.locator(`${EDITOR} video.ok-video[src="https://youtu.be/short"]`),
    ).toHaveCount(1);
  });

  test('a Vimeo link requests its options from oEmbed, and the player gets the title and volume', async ({
    page,
    api,
  }) => {
    const oEmbedRequests = await stubVideoNetwork(page);
    const documentPath = await openDoc(page, api, [
      '<video src="https://vimeo.com/111111" />',
      '<video src="https://vimeo.com/222222/abc123def4" title="Vimeo options" autoplay muted loop controls={false} playsinline={false} />',
      '<video src="https://vimeo.com/333333" title="Vimeo sized" width={400} height={225} />',
    ]);
    const request = (videoUrl: string) =>
      oEmbedRequests.filter((params) => params.get('url') === videoUrl).at(-1);
    await expect
      .poll(() => new Set(oEmbedRequests.map((params) => params.get('url'))))
      .toEqual(
        new Set([
          'https://vimeo.com/111111',
          'https://vimeo.com/222222/abc123def4',
          'https://vimeo.com/333333',
        ]),
      );
    const defaults = request('https://vimeo.com/111111');
    expect(defaults?.get('controls')).toBe('true');
    expect(defaults?.get('playsinline')).toBe('true');
    expect(defaults?.get('responsive')).toBe('true');
    expect(defaults?.get('autoplay')).toBe('false');
    expect(defaults?.get('muted')).toBe('false');
    const options = request('https://vimeo.com/222222/abc123def4');
    expect(options?.get('autoplay')).toBe('true');
    expect(options?.get('muted')).toBe('true');
    expect(options?.get('loop')).toBe('true');
    expect(options?.get('controls')).toBe('false');
    expect(options?.get('playsinline')).toBe('false');
    const sizedRequest = request('https://vimeo.com/333333');
    expect(sizedRequest?.get('responsive')).toBe('false');
    expect(sizedRequest?.get('width')).toBe('400');
    expect(sizedRequest?.get('height')).toBe('225');

    const iframes = page.locator(`${EDITOR} .ok-video-vimeo iframe`);
    await expect(iframes).toHaveCount(3);
    await expect(iframes.nth(0)).toHaveAttribute('src', /^https:\/\/player\.vimeo\.com\/video\//);
    await expect(iframes.nth(0)).toHaveAttribute('title', 'Vimeo video player');
    await expect(iframes.nth(1)).toHaveAttribute('title', 'Vimeo options');
    await expect(page.locator(`${EDITOR} .ok-video-vimeo[title="Vimeo options"]`)).toHaveCount(1);
    await expect(page.locator(`${EDITOR} .ok-video-vimeo[title="Vimeo sized"]`)).toHaveCSS(
      'width',
      '400px',
    );
    await expect.poll(() => volumes(iframes.nth(0))).toEqual([1]);
    await expect.poll(() => volumes(iframes.nth(1))).toEqual([0]);

    await api.replaceDoc(
      documentPath,
      [
        '# Videos',
        '<video src="https://vimeo.com/111111" title="Vimeo renamed" muted />',
        '<video src="https://vimeo.com/222222/abc123def4" title="Vimeo options" autoplay muted loop controls={false} playsinline={false} />',
        '<video src="https://vimeo.com/333333" title="Vimeo sized" width={400} height={225} />',
        '',
      ].join('\n\n'),
    );
    await expect(iframes.nth(0)).toHaveAttribute('title', 'Vimeo renamed');
    await expect.poll(async () => (await volumes(iframes.nth(0))).at(-1)).toBe(0);
  });

  test('a Loom link loads the embed URL with the descriptor options', async ({ page, api }) => {
    await stubVideoNetwork(page);
    await openDoc(page, api, [
      `<video src="https://www.loom.com/share/${LOOM_ID}?t=2m30s" title="Loom walkthrough" autoplay muted width={400} />`,
      `<video src="https://loom.com/share/${LOOM_ID}" />`,
      '<video src="https://www.loom.com/share/short" title="Short loom" />',
    ]);
    const iframes = page.locator(`${EDITOR} .ok-video-loom iframe`);
    await expect(iframes).toHaveCount(2);

    const walkthrough = iframes.nth(0);
    await expect(walkthrough).toHaveAttribute(
      'src',
      `https://www.loom.com/embed/${LOOM_ID}?t=2m30s&autoplay=true&muted=true`,
    );
    await expect(walkthrough).toHaveAttribute('title', 'Loom walkthrough');
    await expect(walkthrough).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    await expect(walkthrough).toHaveAttribute('allow', /autoplay/);
    await expect(walkthrough).toHaveAttribute('allow', /fullscreen/);
    await expect(walkthrough).toHaveAttribute('allowfullscreen', '');
    const wrapper = page.locator(`${EDITOR} .ok-video-loom[title="Loom walkthrough"]`);
    await expect(wrapper).toHaveCSS('width', '400px');

    await expect(iframes.nth(1)).toHaveAttribute('src', `https://www.loom.com/embed/${LOOM_ID}`);
    await expect(iframes.nth(1)).toHaveAttribute('title', 'Loom video player');

    await expect(
      page.locator(`${EDITOR} video.ok-video[src="https://www.loom.com/share/short"]`),
    ).toHaveCount(1);
  });
});
