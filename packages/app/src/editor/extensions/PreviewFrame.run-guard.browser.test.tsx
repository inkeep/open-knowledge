import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PreviewFrame } from './PreviewFrame';
import { buildPreviewIframeHeader } from './preview-iframe-header';
import {
  localPreviewRunStore,
  PREVIEW_RUN_BEAT_MS,
  PREVIEW_RUN_STALE_MS,
  previewRunFingerprint,
  windowPreviewRunGuard,
} from './preview-run-guard';

const looping = '<script>for (;;) {}</script>';
const lightHeader = buildPreviewIframeHeader('light');
const darkHeader = buildPreviewIframeHeader('dark');
const heldMessage = 'This preview may have frozen the page last time, so it has not started.';

function loadFrame(container: HTMLElement, title: string): void {
  const frame = container.querySelector<HTMLIFrameElement>(`iframe[title="${title}"]`);
  if (!frame) throw new Error(`Expected the ${title} frame`);
  Object.defineProperty(frame, 'contentWindow', {
    configurable: true,
    value: { postMessage: () => {} },
  });
  fireEvent.load(frame);
}

function liveRecords() {
  return localPreviewRunStore.readLive();
}

function liveRuns(): string[] {
  return liveRecords().flatMap(({ record }) => record.runs);
}

describe('PreviewFrame run guard', () => {
  afterEach(() => {
    cleanup();
    windowPreviewRunGuard().beat();
    localPreviewRunStore.writeStopped({});
    for (const { windowId } of liveRecords()) localPreviewRunStore.removeLive(windowId);
  });

  test('records a preview as running once its content is handed to the frame, until the frame is removed', () => {
    const { container, unmount } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(liveRuns()).toEqual([]);
    loadFrame(container, 'HTML preview');
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);
    unmount();
    windowPreviewRunGuard().beat();
    expect(liveRuns()).toEqual([]);
  });

  test('keeps refreshing the record by itself while the preview runs', async () => {
    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    loadFrame(container, 'HTML preview');
    const [first] = liveRecords();
    await new Promise((resolve) => setTimeout(resolve, PREVIEW_RUN_BEAT_MS * 1.5));
    const [later] = liveRecords();
    expect(later?.windowId).toBe(first?.windowId);
    expect(later?.record.beatAt).toBeGreaterThan(first?.record.beatAt ?? Number.POSITIVE_INFINITY);
  });

  test('holds content another window left running when it went quiet, until the reader runs it', () => {
    localPreviewRunStore.writeLive('frozen-window', {
      beatAt: Date.now() - PREVIEW_RUN_STALE_MS * 2,
      visible: true,
      runs: [previewRunFingerprint(looping)],
    });

    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(heldMessage)).toBeTruthy();
    expect(liveRecords().map(({ windowId }) => windowId)).not.toContain('frozen-window');

    fireEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    const frame = container.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(document.activeElement).toBe(frame);
    expect(localPreviewRunStore.readStopped()).toEqual({});
  });

  test('withdraws the record while the browser freezes the page, and writes it again on resume or page hide', () => {
    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    loadFrame(container, 'HTML preview');
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);

    document.dispatchEvent(new Event('freeze'));
    expect(liveRuns()).toEqual([]);
    document.dispatchEvent(new Event('resume'));
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);

    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(liveRuns()).toEqual([]);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);
  });

  test('holds the same content under another theme header', () => {
    localPreviewRunStore.writeStopped({ [previewRunFingerprint(looping)]: Date.now() });
    const { container, rerender } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    rerender(<PreviewFrame header={darkHeader} content={looping} title="HTML preview" />);
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(heldMessage)).toBeTruthy();
  });

  test('runs other content normally while one preview is held', () => {
    localPreviewRunStore.writeStopped({ [previewRunFingerprint(looping)]: Date.now() });
    const { container } = renderWithI18n(
      <>
        <PreviewFrame header={lightHeader} content={looping} title="Held preview" />
        <PreviewFrame header={lightHeader} content="<p>fine</p>" title="Running preview" />
      </>,
    );
    expect(container.querySelector('iframe[title="Held preview"]')).toBeNull();
    expect(container.querySelector('iframe[title="Running preview"]')).not.toBeNull();
  });
});
