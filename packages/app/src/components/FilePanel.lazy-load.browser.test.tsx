import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  comeOnline,
  goOffline,
  keepNetworkUnreachable,
  OFFLINE_NOTICE,
  PATH,
  readsOnline,
  releaseFilePanelCase,
  renderAppWithFreshFilePanel,
  serverAnswers,
  silenceExpectedErrors,
} from './FilePanel.lazy.test-helper';

const REST_OF_APP = <p>The rest of the app</p>;

const timeline = vi.hoisted(() => ({
  ready: null as Promise<void> | null,
  crashes: false,
}));

vi.mock('./FileTimeline', async () => {
  const { use } = await import('react');
  return {
    FileTimeline: ({ path }: { path: string }) => {
      if (timeline.ready !== null) use(timeline.ready);
      if (timeline.crashes) throw new Error('the Timeline broke while rendering');
      return <p>Timeline of {path}</p>;
    },
  };
});

function afterTwoFrames(): Promise<void> {
  return act(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

beforeEach(() => {
  timeline.ready = null;
  timeline.crashes = false;
  silenceExpectedErrors();
  keepNetworkUnreachable();
});

afterEach(releaseFilePanelCase);

test.each([
  ['the connection comes back', comeOnline, true],
  ['the server answers while the browser still reads offline', serverAnswers, false],
])(
  'while its Timeline is still loading, the panel of a file opened offline switches from the offline notice to loading when %s',
  async (_, reconnect, browserReadsOnline) => {
    goOffline();
    const { promise: ready, resolve: finishLoading } = Promise.withResolvers<void>();
    timeline.ready = ready;

    await renderAppWithFreshFilePanel(REST_OF_APP);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(OFFLINE_NOTICE));
    expect(screen.getByText('The rest of the app')).toBeTruthy();

    reconnect();

    expect(navigator.onLine).toBe(browserReadsOnline);
    expect(screen.queryByText(OFFLINE_NOTICE)).toBeNull();
    expect(await screen.findByText('Loading timeline history')).toBeTruthy();
    expect(screen.queryByText(`Timeline of ${PATH}`)).toBeNull();

    await act(async () => finishLoading());
    expect(await screen.findByText(`Timeline of ${PATH}`)).toBeTruthy();
  },
);

test('the offline notice is written only while the panel is on screen', async () => {
  goOffline();

  const { expand } = await renderAppWithFreshFilePanel(REST_OF_APP, { isCollapsed: true });
  await afterTwoFrames();
  await afterTwoFrames();

  expect(screen.getByRole('heading', { name: 'Timeline' })).toBeTruthy();
  expect(screen.queryByText(OFFLINE_NOTICE)).toBeNull();

  expand();
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(OFFLINE_NOTICE));
});

test('a Timeline that loads and then throws while rendering still reaches the app boundary', async () => {
  readsOnline(true);
  timeline.crashes = true;

  await renderAppWithFreshFilePanel(REST_OF_APP);

  const alert = await screen.findByRole('alert');
  expect(alert.getAttribute('data-slot')).toBe('app-error-boundary');
  expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(await screen.findByText('the Timeline broke while rendering')).toBeTruthy();
  expect(screen.queryByText('The rest of the app')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Timeline' })).toBeNull();
});
