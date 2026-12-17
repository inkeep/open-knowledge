import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  blockMarker,
  expect,
  generateTallDoc,
  scrollWysiwygBlockToTop,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const WYSIWYG = '.ProseMirror:not(.composer-prosemirror)';
const FLASH = '.ok-agent-insert-flash';
const EDGE_EPSILON_PX = 3;
const BLOCK_COUNT = 400;
const READING_AT = 150;
const OFFSCREEN_EDIT_AT = 320;
const TALL_EDIT_FROM = 300;
const TALL_EDIT_TO = 360;
const SEED_STUB = 'seed';

type FlashWindow = {
  __okFlashSeen?: boolean;
  __okRearmFlashWatch?: () => void;
  __okReadableFlash?: () => boolean;
};

function documentPath(label: string): string {
  return `agent-follow-scroll-${label}-${randomUUID().slice(0, 8)}`;
}

function bumpBlock(markdown: string, marker: string): string {
  const needle = `**${marker}** `;
  const at = markdown.indexOf(needle);
  if (at === -1) throw new Error(`bumpBlock: ${marker} not found`);
  const charAt = at + needle.length;
  const swapped = markdown[charAt] === markdown[charAt].toUpperCase() ? 'x' : 'X';
  return `${markdown.slice(0, charAt)}${swapped}${markdown.slice(charAt + 1)}`;
}

async function watchFlash(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as FlashWindow;
    w.__okFlashSeen = false;
    const readableFlash = (): boolean => {
      const clip = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="editor-scroll-container"]'),
      ).find((el) => el.getClientRects().length > 0);
      return clip?.querySelector('.ok-agent-insert-flash') != null;
    };
    w.__okReadableFlash = readableFlash;
    const options = {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class'],
    };
    const observer = new MutationObserver(() => {
      if (!readableFlash()) return;
      w.__okFlashSeen = true;
      observer.disconnect();
    });
    w.__okRearmFlashWatch = () => observer.observe(document, options);
    observer.observe(document, options);
  });
}

async function openTallDoc(
  page: Page,
  api: ApiHelpers,
  name: string,
): Promise<{ markdown: string }> {
  const { markdown } = generateTallDoc({ blockCount: BLOCK_COUNT });
  const warmName = `${name}-warm`;
  await api.seedDocs([
    { name, markdown: SEED_STUB },
    { name: warmName, markdown: SEED_STUB },
  ]);
  await api.testReset(warmName);
  await watchFlash(page);

  await page.goto(`/#/${warmName}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(WYSIWYG).first()).toBeVisible();

  await armFlashWatch(page);
  await api.writeAsAgent(warmName, `${SEED_STUB} warm`, {
    agentId: 'warm-agent',
    agentName: 'WarmAgent',
  });
  await drainFlash(page, 'the warm document');

  await armFlashWatch(page);
  await api.writeAsAgent(name, markdown, { agentId: 'seed-agent', agentName: 'SeedAgent' });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(WYSIWYG).first()).toBeVisible();
  return { markdown };
}

async function topReadableMarker(page: Page): Promise<string | null> {
  return page.evaluate((epsilonPx) => {
    const clip = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="editor-scroll-container"]'),
    ).find((el) => el.getClientRects().length > 0);
    if (clip === undefined) return null;
    const clipRect = clip.getBoundingClientRect();
    for (const w of Array.from(clip.querySelectorAll<HTMLElement>('.ok-chunk-wrapper'))) {
      if (w.getClientRects().length === 0) continue;
      const r = w.getBoundingClientRect();
      if (r.bottom > clipRect.top + epsilonPx && r.top < clipRect.bottom) {
        return (w.textContent ?? '').match(/OKBLK\d+/)?.[0] ?? null;
      }
    }
    return null;
  }, EDGE_EPSILON_PX);
}

async function markerIsReadable(page: Page, marker: string): Promise<boolean> {
  return page.evaluate(
    ([epsilonPx, wanted]) => {
      const clip = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="editor-scroll-container"]'),
      ).find((el) => el.getClientRects().length > 0);
      if (clip === undefined) return false;
      const clipRect = clip.getBoundingClientRect();
      const block = Array.from(clip.querySelectorAll<HTMLElement>('.ok-chunk-wrapper')).find(
        (w) => (w.textContent ?? '').match(/OKBLK\d+/)?.[0] === wanted,
      );
      if (block === undefined) return false;
      const r = block.getBoundingClientRect();
      return r.bottom > clipRect.top + epsilonPx && r.top < clipRect.bottom - epsilonPx;
    },
    [EDGE_EPSILON_PX, marker] as const,
  );
}

async function armFlashWatch(page: Page): Promise<void> {
  await expect(
    page.locator(FLASH),
    'a prior agent-flash decoration was still attached when the watch re-armed',
  ).toHaveCount(0);
  await page.evaluate(() => {
    const w = window as unknown as FlashWindow;
    const rearm = w.__okRearmFlashWatch;
    if (rearm === undefined)
      throw new Error('armFlashWatch: the flash watcher was never installed');
    w.__okFlashSeen = false;
    rearm();
  });
}

async function drainFlash(page: Page, subject: string): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const w = window as unknown as FlashWindow;
          const readable = w.__okReadableFlash;
          if (readable === undefined)
            throw new Error('drainFlash: the flash watcher was never installed');
          return w.__okFlashSeen === true && !readable();
        }),
      { message: `the agent-flash replay for ${subject} never both fired and cleared` },
    )
    .toBe(true);
}

test('opening a document an agent just wrote leaves the reader at the top', async ({
  page,
  api,
}) => {
  const name = documentPath('open-after-write');
  await openTallDoc(page, api, name);

  await drainFlash(page, 'the document under test');

  expect(
    await topReadableMarker(page),
    'opening a freshly agent-written document scrolled the reader into its middle',
  ).toBe(blockMarker(0));
});

test('a document-spanning agent write leaves a reader where they already were', async ({
  page,
  api,
}) => {
  const name = documentPath('spanning');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');

  await scrollWysiwygBlockToTop(page, blockMarker(READING_AT));
  const before = await topReadableMarker(page);
  expect(before, 'setup did not park the reader on the anchor block').toBe(blockMarker(READING_AT));

  await armFlashWatch(page);
  const spanning = bumpBlock(bumpBlock(markdown, blockMarker(0)), blockMarker(BLOCK_COUNT - 1));
  await api.writeAsAgent(name, spanning, { agentId: 'follow-probe', agentName: 'FollowProbe' });

  await drainFlash(page, 'the document under test');

  const after = await topReadableMarker(page);
  expect(after, `a whole-document agent write scrolled the reader from ${before} to ${after}`).toBe(
    before,
  );
});

test('an agent write below the fold is still followed toward', async ({ page, api }) => {
  const name = documentPath('offscreen');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');

  await scrollWysiwygBlockToTop(page, blockMarker(0));
  expect(await topReadableMarker(page), 'setup did not park the reader at the top').toBe(
    blockMarker(0),
  );

  const edited = bumpBlock(markdown, blockMarker(OFFSCREEN_EDIT_AT));
  await api.writeAsAgent(name, edited, { agentId: 'follow-probe', agentName: 'FollowProbe' });

  await expect
    .poll(() => markerIsReadable(page, blockMarker(OFFSCREEN_EDIT_AT)), {
      message: 'the follow-scroll did not bring the off-screen agent write into view',
    })
    .toBe(true);
});

test('with automatic following off, only the agent you follow is followed toward a write below the fold', async ({
  page,
  api,
}) => {
  await page.addInitScript(() => localStorage.setItem('ok-acp-follow-file-v1', '0'));
  const name = documentPath('followed-only');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');

  await scrollWysiwygBlockToTop(page, blockMarker(0));
  expect(await topReadableMarker(page), 'setup did not park the reader at the top').toBe(
    blockMarker(0),
  );

  await armFlashWatch(page);
  const unfollowed = bumpBlock(markdown, blockMarker(OFFSCREEN_EDIT_AT));
  await api.writeAsAgent(name, unfollowed, { agentId: 'follow-probe', agentName: 'FollowProbe' });
  await drainFlash(page, 'the write of an agent no one follows');
  expect(
    await topReadableMarker(page),
    'a write by an agent no one follows moved the reader off the top',
  ).toBe(blockMarker(0));

  await page
    .locator('[data-slot="presence-bar"] [data-presence-badge="agent"][aria-label*="FollowProbe"]')
    .click();
  await expect(page.locator('[data-follow-pill]')).toContainText('FollowProbe');

  const followed = bumpBlock(unfollowed, blockMarker(OFFSCREEN_EDIT_AT + 20));
  await api.writeAsAgent(name, followed, { agentId: 'follow-probe', agentName: 'FollowProbe' });

  await expect
    .poll(() => markerIsReadable(page, blockMarker(OFFSCREEN_EDIT_AT + 20)), {
      message: 'the write of the agent you follow did not come into view',
    })
    .toBe(true);
});

test('an agent that edits the page you are typing in does not start following it', async ({
  page,
  api,
}) => {
  const name = documentPath('typing-here');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');
  await page.locator(WYSIWYG).click();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest('.ProseMirror') !== null))
    .toBe(true);

  await armFlashWatch(page);
  await api.writeAsAgent(name, bumpBlock(markdown, blockMarker(OFFSCREEN_EDIT_AT)), {
    agentId: 'typing-probe',
    agentName: 'TypingProbe',
  });
  await drainFlash(page, 'the write made while you type');

  await expect(page.locator('[data-follow-pill]')).toHaveCount(0);
});

test('an agent write taller than the screen below the fold is followed to its start', async ({
  page,
  api,
}) => {
  const name = documentPath('tall');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');

  await scrollWysiwygBlockToTop(page, blockMarker(0));
  expect(await topReadableMarker(page), 'setup did not park the reader at the top').toBe(
    blockMarker(0),
  );

  let edited = markdown;
  for (let index = TALL_EDIT_FROM; index <= TALL_EDIT_TO; index++) {
    edited = bumpBlock(edited, blockMarker(index));
  }
  await api.writeAsAgent(name, edited, { agentId: 'follow-probe', agentName: 'FollowProbe' });

  await expect
    .poll(() => markerIsReadable(page, blockMarker(TALL_EDIT_FROM)), {
      message:
        'the follow-scroll did not bring the start of the tall off-screen agent write into view',
    })
    .toBe(true);
});

test('activating a document soon after an agent wrote below its fold follows the write', async ({
  page,
  api,
}) => {
  const name = documentPath('activation');
  const { markdown } = await openTallDoc(page, api, name);
  await drainFlash(page, 'the document under test');

  await scrollWysiwygBlockToTop(page, blockMarker(0));
  expect(await topReadableMarker(page), 'setup did not park the reader at the top').toBe(
    blockMarker(0),
  );

  await page.evaluate((warm) => {
    window.location.hash = `#/${warm}.md`;
  }, `${name}-warm`);
  await waitForActiveProviderSynced(page);
  await expect
    .poll(() => topReadableMarker(page), { message: 'the warm document never became active' })
    .toBeNull();

  const edited = bumpBlock(markdown, blockMarker(OFFSCREEN_EDIT_AT));
  await api.writeAsAgent(name, edited, { agentId: 'follow-probe', agentName: 'FollowProbe' });
  await page.evaluate((doc) => {
    window.location.hash = `#/${doc}.md`;
  }, name);

  await expect
    .poll(() => markerIsReadable(page, blockMarker(OFFSCREEN_EDIT_AT)), {
      message: 'activating the document did not bring the recent off-screen agent write into view',
    })
    .toBe(true);
});
