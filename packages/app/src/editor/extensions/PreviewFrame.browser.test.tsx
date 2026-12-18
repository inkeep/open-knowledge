import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PreviewFrame } from './PreviewFrame';
import { buildPreviewIframeHeader } from './preview-iframe-header';
import {
  localPreviewRunStore,
  previewRunFingerprint,
  windowPreviewRunGuard,
} from './preview-run-guard';

const TARGET_PATH = '/__preview-frame-handoff-target.html';
const SECRET_MARKER = 'SECRET_PREVIEW_CONTENT_PRD_13256';

function crossOriginLoopbackUrl(pathname: string): string {
  const otherHost = window.location.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
  const port = window.location.port ? `:${window.location.port}` : '';
  return `${window.location.protocol}//${otherHost}${port}${pathname}`;
}

describe('PreviewFrame document hand-off', () => {
  afterEach(async () => {
    cleanup();
    await commands.stopServingPathBytes();
    windowPreviewRunGuard().beat();
    localPreviewRunStore.writeStopped({});
    for (const { windowId } of localPreviewRunStore.readLive()) {
      localPreviewRunStore.removeLive(windowId);
    }
  });

  test('applies a theme sent immediately after the document handoff', async () => {
    let dark: boolean | undefined;
    const report = (event: MessageEvent) => {
      if (typeof event.data?.dark === 'boolean') dark = event.data.dark;
    };
    const frameRef = { current: null as HTMLIFrameElement | null };
    let sent = false;
    window.addEventListener('message', report);
    try {
      renderWithI18n(
        <PreviewFrame
          frameRef={frameRef}
          header={buildPreviewIframeHeader('light')}
          title="HTML preview"
          onLoad={() => {
            if (sent) return;
            sent = true;
            frameRef.current?.contentWindow?.postMessage({ okPreviewTheme: 'dark' }, '*');
          }}
          content={`<script>
            addEventListener('message', () => parent.postMessage({dark: document.documentElement.classList.contains('dark')}, '*'));
          </script>`}
        />,
      );
      await expect.poll(() => dark, { timeout: 5_000 }).toBe(true);
    } finally {
      window.removeEventListener('message', report);
    }
  });

  test('inline author code cannot obtain the private press port from the handoff event', async () => {
    let exposed: boolean | undefined;
    const report = (event: MessageEvent) => {
      if (typeof event.data?.pressPortExposed === 'boolean') exposed = event.data.pressPortExposed;
    };
    window.addEventListener('message', report);
    try {
      renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          title="HTML preview"
          content={`<script>
            const port = window.event?.ports?.[0];
            port?.postMessage(performance.timeOrigin + performance.now());
            parent.postMessage({pressPortExposed: Boolean(port)}, '*');
          </script>`}
        />,
      );
      await expect.poll(() => exposed, { timeout: 5_000 }).toBe(false);
    } finally {
      window.removeEventListener('message', report);
    }
  });

  test('renders initial HTML once per mount and never posts HTML to a navigated page', async () => {
    const targetUrl = crossOriginLoopbackUrl(TARGET_PATH);
    await commands.servePathBytes({
      pathname: TARGET_PATH,
      contentType: 'text/html; charset=utf-8',
      body: [
        '<!doctype html>',
        '<html lang="en"><body>',
        '<p id="dest">destination</p>',
        '<script>',
        "addEventListener('message', (event) => {",
        "  parent.postMessage({ previewTargetMessage: event.data }, '*');",
        '});',
        "parent.postMessage({ previewTargetLoaded: true }, '*');",
        '</script>',
        '</body></html>',
      ].join('\n'),
    });

    const initialRenders: string[] = [];
    const targetMessages: unknown[] = [];
    let targetLoaded = false;
    let loadEvents = 0;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (typeof data.previewInitialRendered === 'string') {
        initialRenders.push(data.previewInitialRendered);
      }
      if (data.previewTargetLoaded === true) {
        targetLoaded = true;
      }
      if ('previewTargetMessage' in data) {
        targetMessages.push(data.previewTargetMessage);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const content = [
        `<p id="secret">${SECRET_MARKER}</p>`,
        '<script>',
        "addEventListener('message', (event) => {",
        '  if (event.data && event.data.previewNavigate === true) {',
        `    location.assign(${JSON.stringify(targetUrl)});`,
        '  }',
        '});',
        "parent.postMessage({ previewInitialRendered: document.getElementById('secret').textContent }, '*');",
        '</script>',
      ].join('\n');

      const { container } = renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={content}
          title="HTML preview"
          onLoad={() => {
            loadEvents += 1;
          }}
        />,
      );

      await expect
        .poll(() => ({ renders: initialRenders.length, loads: loadEvents }), { timeout: 5_000 })
        .toEqual({ renders: 1, loads: 2 });
      expect(initialRenders).toEqual([SECRET_MARKER]);

      const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
      expect(iframe).not.toBeNull();

      const loadsBeforeNavigation = loadEvents;
      iframe?.contentWindow?.postMessage({ previewNavigate: true }, '*');

      await expect
        .poll(() => targetLoaded && loadEvents > loadsBeforeNavigation, { timeout: 5_000 })
        .toBe(true);

      iframe?.contentWindow?.postMessage({ previewProbeSentinel: 'done' }, '*');
      await expect
        .poll(
          () =>
            targetMessages.some(
              (entry) =>
                typeof entry === 'object' &&
                entry !== null &&
                (entry as Record<string, unknown>).previewProbeSentinel === 'done',
            ),
          { timeout: 5_000 },
        )
        .toBe(true);

      const leakedDocuments = targetMessages.filter(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).okPreviewDocument === 'string',
      );
      expect(leakedDocuments).toEqual([]);
      expect(initialRenders).toEqual([SECRET_MARKER]);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });

  test('re-renders HTML after detaching and reinserting the same iframe element', async () => {
    const renders: string[] = [];
    let loadEvents = 0;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === 'object' && typeof data.previewReinserted === 'string') {
        renders.push(data.previewReinserted);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const content = `<p id="body">${SECRET_MARKER}</p><script>parent.postMessage({ previewReinserted: document.getElementById('body').textContent }, '*');</script>`;
      const { container } = renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={content}
          title="HTML preview"
          onLoad={() => {
            loadEvents += 1;
          }}
        />,
      );

      await expect
        .poll(() => ({ renders: renders.length, loads: loadEvents }), { timeout: 5_000 })
        .toEqual({ renders: 1, loads: 2 });
      const fingerprint = previewRunFingerprint(content);
      const liveRuns = () => localPreviewRunStore.readLive().flatMap(({ record }) => record.runs);
      expect(liveRuns()).toEqual([fingerprint]);

      const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
      const parent = iframe?.parentElement;
      if (!iframe || !parent) throw new Error('Expected mounted preview iframe');

      iframe.remove();
      expect(iframe.isConnected).toBe(false);
      windowPreviewRunGuard().beat();
      expect(liveRuns()).toEqual([]);

      parent.append(iframe);
      expect(container.querySelector('iframe[title="HTML preview"]')).toBe(iframe);

      await expect.poll(() => renders, { timeout: 5_000 }).toEqual([SECRET_MARKER, SECRET_MARKER]);
      expect(liveRuns()).toEqual([fingerprint]);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });

  test('remounts and renders updated HTML when content changes', async () => {
    const rendered: string[] = [];
    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === 'object' && typeof data.previewVersion === 'string') {
        rendered.push(data.previewVersion);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const header = buildPreviewIframeHeader('light');
      const page = (version: string) =>
        `<p>${version}</p><script>parent.postMessage({ previewVersion: ${JSON.stringify(version)} }, '*');</script>`;

      const { rerender } = renderWithI18n(
        <PreviewFrame header={header} content={page('v1')} title="HTML preview" />,
      );
      await expect.poll(() => rendered, { timeout: 5_000 }).toEqual(['v1']);

      rerender(<PreviewFrame header={header} content={page('v2')} title="HTML preview" />);
      await expect.poll(() => rendered, { timeout: 5_000 }).toEqual(['v1', 'v2']);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });
});
