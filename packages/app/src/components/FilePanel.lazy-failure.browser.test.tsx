import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_SERVER_STATUS, refusedStatus } from '@/test-utils/brain-server-reads.test-helper';
import {
  CHUNK_FAILURE,
  CHUNK_FAILURE_CAUSES,
  comeOnline,
  goOffline,
  keepNetworkUnreachable,
  OFFLINE_FAILURE,
  OTHER_PATH,
  readsOnline,
  releaseFilePanelCase,
  renderAppWithFreshFilePanel,
  serverAnswers,
  silenceExpectedErrors,
} from './FilePanel.lazy.test-helper';

const REST_OF_APP = <p>The rest of the app</p>;
const CLOUD_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function openOnCloudBrainPage(): void {
  const runnerUrl = window.location.href;
  onTestFinished(() => {
    window.history.replaceState(null, '', runnerUrl);
    setBrowserBrainId(null);
  });
  window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
  setBrowserBrainId(CLOUD_BRAIN_ID);
}

function serverInfoAnswers(answer: () => Response): void {
  vi.spyOn(window, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (!url.pathname.endsWith(`/v1/brains/${CLOUD_BRAIN_ID}/server/status`))
      throw new TypeError(`unexpected fetch ${url.pathname}`);
    return answer();
  });
}

vi.mock('./FileTimeline', () => ({
  get FileTimeline() {
    throw new TypeError(
      'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/FileTimeline-CpoQB_sc.js',
    );
  },
}));

beforeEach(() => {
  silenceExpectedErrors();
  keepNetworkUnreachable();
});

afterEach(releaseFilePanelCase);

test('a file Timeline whose chunk fails to load while online keeps the failure inside the panel and offers Reload', async () => {
  readsOnline(true);

  await renderAppWithFreshFilePanel(REST_OF_APP);

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(CHUNK_FAILURE);
  expect(alert.textContent).toContain(CHUNK_FAILURE_CAUSES);
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Timeline' })).toBeTruthy();
  expect(screen.getByText('The rest of the app')).toBeTruthy();
});

test('after the file Timeline failed to load, a file opened while the device reads offline says so as a hint, keeps Reload available, and names the online causes once the connection is back', async () => {
  readsOnline(true);
  const { open } = await renderAppWithFreshFilePanel(REST_OF_APP);
  const shownOnline = await screen.findByRole('alert');
  goOffline();

  open(OTHER_PATH);

  const alert = screen.getByRole('alert');
  expect(alert).not.toBe(shownOnline);
  expect(alert.textContent).toContain(CHUNK_FAILURE);
  expect(alert.textContent).toContain(OFFLINE_FAILURE);
  const reload = screen.getByRole('button', { name: 'Reload' });
  expect(reload.getAttribute('aria-disabled')).toBeNull();
  expect(reload.matches(':disabled')).toBe(false);

  comeOnline();

  expect(screen.getByRole('alert').textContent).toContain(CHUNK_FAILURE_CAUSES);
  expect(screen.getByRole('alert').textContent).not.toContain(OFFLINE_FAILURE);
  expect(screen.getByRole('button', { name: 'Reload' }).getAttribute('aria-disabled')).toBeNull();
});

test('a file Timeline that failed to load shows the failure with Reload for another file opened afterwards', async () => {
  readsOnline(true);
  const { open } = await renderAppWithFreshFilePanel(REST_OF_APP);
  const firstFile = await screen.findByRole('alert');

  open(OTHER_PATH);

  const alert = await screen.findByRole('alert');
  expect(alert).not.toBe(firstFile);
  expect(alert.textContent).toContain(CHUNK_FAILURE);
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
});

test.each([
  {
    answer: 'its status',
    response: () => Response.json(BRAIN_SERVER_STATUS),
  },
  {
    answer: 'a malformed proxy response',
    response: () =>
      new Response('<html>upstream unavailable</html>', {
        headers: { 'content-type': 'text/html' },
      }),
  },
  {
    answer: 'a temporary server error',
    response: () => refusedStatus(503, 'SERVICE_UNAVAILABLE'),
  },
])(
  'on a Cloud brain page that reads offline while the server answers with $answer, a file Timeline whose chunk fails to load offers Reload inside the panel',
  async ({ response }) => {
    openOnCloudBrainPage();
    serverInfoAnswers(response);
    goOffline();
    serverAnswers();

    await renderAppWithFreshFilePanel(REST_OF_APP);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(CHUNK_FAILURE);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Timeline' })).toBeTruthy();
    expect(screen.getByText('The rest of the app')).toBeTruthy();
  },
);
