import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PreviewFrame } from './PreviewFrame';
import { buildPreviewIframeHeader } from './preview-iframe-header';
import {
  localPreviewRunStore,
  previewKeyboardStops,
  previewRunFingerprint,
  windowPreviewRunGuard,
} from './preview-run-guard';

const FOCUS_GRABBING_PAGE = [
  '<input id="trap" aria-label="trap">',
  '<div style="height: 2000px"></div>',
  '<script>',
  "addEventListener('scroll', () => parent.postMessage({ previewScrollY: scrollY }, '*'));",
  "document.addEventListener('pointerdown', () => parent.postMessage({ previewPointerDown: true }, '*'));",
  "addEventListener('message', (event) => {",
  '  if (!event.data || event.data.previewPing !== true) return;',
  "  requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage({ previewPong: true }, '*')));",
  '});',
  "addEventListener('message', (event) => {",
  '  if (!event.data || event.data.previewGrabFocus !== true) return;',
  "  document.getElementById('trap').focus();",
  '  window.focus();',
  "  parent.postMessage({ previewGrabbed: true }, '*');",
  '});',
  "document.addEventListener('keydown', (event) => {",
  "  parent.postMessage({ previewFrameKey: event.key }, '*');",
  '});',
  "parent.postMessage({ previewReady: true }, '*');",
  '</script>',
].join('\n');

const COVER_NAME = 'Click to use this preview';
const STOPPED_MESSAGE =
  'This preview took the keyboard while it was not in use, so it was stopped.';

interface FrameWatch {
  ready: () => number;
  grabs: () => number;
  scrollY: () => number;
  pointerDowns: () => number;
  pongs: () => number;
  frameKeys: string[];
  stop: () => void;
}

function watchFrame(): FrameWatch {
  let ready = 0;
  let grabs = 0;
  let scrollY = 0;
  let pointerDowns = 0;
  let pongs = 0;
  const frameKeys: string[] = [];
  const onMessage = (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    if (data.previewReady === true) ready += 1;
    if (data.previewGrabbed === true) grabs += 1;
    if (typeof data.previewScrollY === 'number') scrollY = data.previewScrollY;
    if (data.previewPointerDown === true) pointerDowns += 1;
    if (data.previewPong === true) pongs += 1;
    if (typeof data.previewFrameKey === 'string') frameKeys.push(data.previewFrameKey);
  };
  window.addEventListener('message', onMessage);
  return {
    ready: () => ready,
    grabs: () => grabs,
    scrollY: () => scrollY,
    pointerDowns: () => pointerDowns,
    pongs: () => pongs,
    frameKeys,
    stop: () => window.removeEventListener('message', onMessage),
  };
}

function currentFrame(container: HTMLElement): HTMLIFrameElement {
  const frame = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
  if (!frame) throw new Error('Expected the preview frame');
  return frame;
}

async function renderGrabbingPreview(watch: FrameWatch) {
  const readyBefore = watch.ready();
  const field = document.createElement('input');
  field.setAttribute('aria-label', 'Page field');
  field.dataset.pageFixture = '';
  document.body.append(field);
  const { container } = renderWithI18n(
    <div data-preview-host="" style={{ width: 320, height: 240 }}>
      <div style={{ height: 200 }}>
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={FOCUS_GRABBING_PAGE}
          title="HTML preview"
        />
      </div>
      <div
        data-testid="preview-handle"
        style={{ height: 40 }}
        onPointerDown={(event) => event.preventDefault()}
      />
    </div>,
  );
  await expect.poll(() => watch.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
  return { field, container };
}

function renderStoppedPreview() {
  return renderWithI18n(
    <div style={{ width: 320, height: 200 }}>
      <PreviewFrame
        header={buildPreviewIframeHeader('light')}
        content={FOCUS_GRABBING_PAGE}
        title="HTML preview"
      />
    </div>,
  );
}

async function engageFromField(watch: FrameWatch) {
  const { field, container } = await renderGrabbingPreview(watch);
  field.focus();
  await userEvent.click(screen.getByRole('button', { name: COVER_NAME }));
  const frame = currentFrame(container);
  expect(document.activeElement).toBe(frame);
  return { field, container, frame };
}

function nextTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function settleFrame(watch: FrameWatch, frame: HTMLIFrameElement) {
  const before = watch.pongs();
  frame.contentWindow?.postMessage({ previewPing: true }, '*');
  await expect.poll(() => watch.pongs(), { timeout: 5_000 }).toBe(before + 1);
}

async function grabFocus(watch: FrameWatch, frame: HTMLIFrameElement) {
  const before = watch.grabs();
  frame.contentWindow?.postMessage({ previewGrabFocus: true }, '*');
  await expect.poll(() => watch.grabs(), { timeout: 5_000 }).toBe(before + 1);
}

describe('PreviewFrame keyboard focus', () => {
  let watch: FrameWatch | null = null;

  afterEach(() => {
    watch?.stop();
    watch = null;
    cleanup();
    for (const fixture of document.querySelectorAll('[data-page-fixture]')) fixture.remove();
    previewKeyboardStops.remove(previewRunFingerprint(FOCUS_GRABBING_PAGE));
    windowPreviewRunGuard().beat();
    localPreviewRunStore.writeStopped({});
    for (const { windowId } of localPreviewRunStore.readLive()) {
      localPreviewRunStore.removeLive(windowId);
    }
  });

  test('keeps keys in the page when a preview nobody clicked tries to take focus', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    await grabFocus(watch, currentFrame(container));
    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(field);
    await userEvent.keyboard('typed in the page');

    expect(field.value).toBe('typed in the page');
    expect(watch.frameKeys).toEqual([]);
  });

  test('gives the preview the keyboard after a click on its cover, and stops it when it grabs focus after the person left', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    const frame = currentFrame(container);
    const previewArea = frame.parentElement;
    if (!previewArea) throw new Error('Expected the preview frame to be mounted');
    await userEvent.click(previewArea);
    expect(document.activeElement).toBe(frame);
    expect(screen.queryByRole('button', { name: COVER_NAME })).toBeNull();
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);

    await userEvent.click(field);
    let frameConnectedAtRefocus: boolean | undefined;
    field.addEventListener(
      'focus',
      () => {
        frameConnectedAtRefocus = frame.isConnected;
      },
      { once: true },
    );
    await grabFocus(watch, frame);
    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(field);
    expect(frameConnectedAtRefocus).toBe(false);
    await screen.findByText(STOPPED_MESSAGE);
    expect(container.querySelector('iframe')).toBeNull();
    await userEvent.keyboard('xyz');

    expect(field.value).toBe('xyz');
    expect(watch.frameKeys).toEqual(['a', 'b', 'c']);

    cleanup();
    const remounted = renderStoppedPreview();
    expect(screen.getByText(STOPPED_MESSAGE)).toBeTruthy();
    expect(remounted.container.querySelector('iframe')).toBeNull();

    const readyBefore = watch.ready();
    await userEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBe(readyBefore + 1);
    expect(document.activeElement).toBe(currentFrame(remounted.container));
    expect(screen.queryByRole('button', { name: COVER_NAME })).toBeNull();

    cleanup();
    const afterRun = renderStoppedPreview();
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
    expect(currentFrame(afterRun.container)).toBeTruthy();
  });

  test('gives focus back to an editor that contains the preview', async () => {
    watch = watchFrame();
    const readyBefore = watch.ready();
    const { container } = renderWithI18n(
      <div
        data-testid="containing-editor"
        contentEditable
        suppressContentEditableWarning
        style={{ padding: 24 }}
      >
        <div contentEditable={false} style={{ width: 320, height: 200 }}>
          <PreviewFrame
            header={buildPreviewIframeHeader('light')}
            content={FOCUS_GRABBING_PAGE}
            title="HTML preview"
          />
        </div>
      </div>,
    );
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
    const editor = screen.getByTestId('containing-editor');
    editor.focus();

    await userEvent.click(screen.getByRole('button', { name: COVER_NAME }));
    const frame = currentFrame(container);
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);
    await userEvent.click(editor, { position: { x: 4, y: 4 } });
    await grabFocus(watch, frame);

    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(editor);
    await screen.findByText(STOPPED_MESSAGE);
  });

  test('a stop reaches every open copy of the same preview', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    const other = renderStoppedPreview();
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBe(2);
    field.focus();

    await userEvent.click(within(container).getByRole('button', { name: COVER_NAME }));
    const frame = currentFrame(container);
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);
    await userEvent.click(field);
    await grabFocus(watch, frame);

    await expect
      .poll(() => screen.queryAllByText(STOPPED_MESSAGE).length, { timeout: 5_000 })
      .toBe(2);
    expect(other.container.querySelector('iframe')).toBeNull();
  });

  test('a press outside that moves no focus puts the cover back and takes the keyboard off the preview', async () => {
    watch = watchFrame();
    const { frame } = await engageFromField(watch);
    const inert = document.createElement('div');
    inert.dataset.pageFixture = '';
    inert.style.height = '20px';
    inert.addEventListener('mousedown', (event) => event.preventDefault());
    document.body.append(inert);

    await userEvent.click(inert);
    await nextTask();
    await nextTask();

    expect(screen.getByRole('button', { name: COVER_NAME })).toBeTruthy();
    expect(document.activeElement).not.toBe(frame);
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
  });

  test("a press on the preview's own controls keeps the preview in use", async () => {
    watch = watchFrame();
    const { frame } = await engageFromField(watch);

    await userEvent.click(screen.getByTestId('preview-handle'));
    await nextTask();
    await nextTask();

    expect(document.activeElement).toBe(frame);
    expect(screen.queryByRole('button', { name: COVER_NAME })).toBeNull();
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
  });

  test('scrolls the preview with the wheel only once it is in use', async () => {
    watch = watchFrame();
    const readyBefore = watch.ready();
    const { container } = renderWithI18n(
      <div data-testid="scrolling-page" style={{ width: 360, height: 260, overflowY: 'auto' }}>
        <div style={{ width: 320, height: 200 }}>
          <PreviewFrame
            header={buildPreviewIframeHeader('light')}
            content={FOCUS_GRABBING_PAGE}
            title="HTML preview"
          />
        </div>
        <div style={{ height: 1200 }} />
      </div>,
    );
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
    const scrollingPage = screen.getByTestId('scrolling-page');
    const frame = currentFrame(container);

    await userEvent.wheel(screen.getByRole('button', { name: COVER_NAME }), { delta: { y: 80 } });
    await expect.poll(() => scrollingPage.scrollTop, { timeout: 5_000 }).toBeGreaterThan(0);
    await settleFrame(watch, frame);
    expect(watch.scrollY()).toBe(0);

    await userEvent.click(screen.getByRole('button', { name: COVER_NAME }));
    const pageScrollBefore = scrollingPage.scrollTop;
    await userEvent.wheel(frame, { delta: { y: 600 } });
    await expect.poll(() => watch?.scrollY(), { timeout: 5_000 }).toBeGreaterThan(0);
    expect(scrollingPage.scrollTop).toBe(pageScrollBefore);
  });

  test('a cover that comes back after the person leaves catches the next click', async () => {
    watch = watchFrame();
    const { field, frame } = await engageFromField(watch);
    await userEvent.click(field);

    await userEvent.click(screen.getByRole('button', { name: COVER_NAME }));
    await grabFocus(watch, frame);

    expect(document.activeElement).toBe(frame);
    expect(watch.pointerDowns()).toBe(0);

    await userEvent.click(frame);
    await expect.poll(() => watch?.pointerDowns(), { timeout: 5_000 }).toBe(1);
  });

  test('Tab from the page reaches the cover, not the preview', async () => {
    watch = watchFrame();
    const { field } = await renderGrabbingPreview(watch);
    field.focus();

    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(screen.getByRole('button', { name: COVER_NAME }));
  });

  test('enters the preview from the keyboard through its cover', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    screen.getByRole('button', { name: COVER_NAME }).focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(currentFrame(container));
    await userEvent.keyboard('q');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['q']);
  });
});
