import { defaultScheduler, notifyManager, onlineManager } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { objectLink, showCloudBrainInDesktopWindow } from '@/lib/cloud-media-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import audioFixture from '../../../tests/stress/_fixtures/real-sound.mp3?url';
import videoFixture from '../../../tests/stress/_fixtures/real-video.mp4?url';

const listing = pageListDouble();
vi.mock('@/components/PageListContext', () => ({ useOptionalPageList: () => listing }));
const { Audio } = await import('./Audio');
const { Video } = await import('./Video');

afterEach(cleanup);

test.each([
  ['audio', 'sound.mp3', 'audio/mpeg', audioFixture],
  ['video', 'video.mp4', 'video/mp4', videoFixture],
] as const)(
  'keeps a decoded local %s after the Cloud link fails',
  async (kind, name, type, fixture) => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = `docs/${name}`;
    const bytes = new Uint8Array(await (await fetch(fixture)).arrayBuffer());
    const local = objectLink(bytes, type);
    desktop.local.renderLocally({
      prefix: 'ok-local-asset://0123456789abcdef0123456789abcdef/',
      files: [{ path, root: 'staging', url: local }],
    });
    desktop.local.seed([
      { kind: 'status', relPath: path, status: { kind: 'waiting-for-connection' } },
    ]);
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => {
      onlineManager.setOnline(previousOnline);
      notifyManager.setScheduler(defaultScheduler);
    });
    const mayAnswer = Promise.withResolvers<void>();
    onTestFinished(() => mayAnswer.resolve());
    desktop.endpoint.answerCloud('brains.assets.lookup', async () => {
      await mayAnswer.promise;
      return desktop.endpoint.stateAnswer('cloud_unreachable');
    });
    const { container } = renderWithI18n(
      kind === 'audio' ? (
        <Audio src={`/${path}`} preload="auto" />
      ) : (
        <Video src={`/${path}`} preload="auto" />
      ),
    );
    const decoded = () => {
      const media = container.querySelector(kind);
      expect(media).toBeInstanceOf(HTMLMediaElement);
      if (!(media instanceof HTMLMediaElement))
        throw new Error('the local media element is absent');
      expect(media.readyState).toBeGreaterThanOrEqual(2);
      expect(media.getAttribute('src')).toBe(local);
    };
    await waitFor(decoded);
    mayAnswer.resolve();
    await waitFor(() =>
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .find((query) => query.meta?.diagnostic === 'asset-link')?.state.status,
      ).toBe('error'),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    decoded();
  },
);

test.each([
  ['audio', 'broken.mp3', 'audio/mpeg'],
  ['video', 'broken.mp4', 'video/mp4'],
] as const)(
  'shows media unavailable when both local %s and Cloud links fail',
  async (kind, name, type) => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = `docs/${name}`;
    const local = objectLink(new TextEncoder().encode('not a media file'), type);
    desktop.local.renderLocally({
      prefix: 'ok-local-asset://0123456789abcdef0123456789abcdef/',
      files: [{ path, root: 'staging', url: local }],
    });
    desktop.local.seed([
      { kind: 'status', relPath: path, status: { kind: 'waiting-for-connection' } },
    ]);
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => {
      onlineManager.setOnline(previousOnline);
      notifyManager.setScheduler(defaultScheduler);
    });
    desktop.endpoint.answerCloud('brains.assets.lookup', () =>
      desktop.endpoint.stateAnswer('cloud_unreachable'),
    );
    const { container } = renderWithI18n(
      kind === 'audio' ? (
        <Audio src={`/${path}`} preload="auto" />
      ) : (
        <Video src={`/${path}`} preload="auto" />
      ),
    );
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector(kind)).toBeNull();
  },
);
