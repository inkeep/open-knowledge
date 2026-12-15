import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { sidebarBrainRowLocator } from '../shell-brain-tree.test-helper';
import { localBrain } from '../this-mac-home.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';
const MISSING_ID = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function thisMacHomeWith(brains: readonly LocalListedBrain[]) {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [...brains], nextCursor: null }));
    },
  });
  await window.shownAt('/this-device/');
  return window;
}

function cardTitle(name: string) {
  return within(screen.getByRole('main')).findByRole('link', { name });
}

const atlas = { brain: { host: 'device', brainId: BRAIN_ID } };

test("Open in New Window on a This Mac sidebar row's menu asks for a new window at that brain", async () => {
  const window = await thisMacHomeWith([localBrain(BRAIN_ID, 'Atlas')]);

  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in New Window' }));

  await waitFor(() => expect(window.bridge.requests.openWindow).toEqual([atlas]));
  await window.shownAt('/this-device/');
});

test('Cmd+click, Shift+click and a middle click on a This Mac sidebar row open that brain in a new window, and this window stays where it is', async () => {
  const window = await thisMacHomeWith([localBrain(BRAIN_ID, 'Atlas')]);
  const row = sidebarBrainRowLocator('Atlas');

  await userEvent.click(row, { modifiers: ['Meta'] });
  await userEvent.click(row, { modifiers: ['Shift'] });
  await userEvent.click(row, { button: 'middle' });

  await waitFor(() => expect(window.bridge.requests.openWindow).toEqual([atlas, atlas, atlas]));
  await window.shownAt('/this-device/');
  expect(window.bridge.requests.open).toEqual([]);
});

test("Cmd+click and a middle click on a This Mac card's title open that brain in a new window, and this window stays where it is", async () => {
  const window = await thisMacHomeWith([localBrain(BRAIN_ID, 'Atlas')]);
  const title = await cardTitle('Atlas');

  await userEvent.click(title, { modifiers: ['Meta'] });
  await userEvent.click(title, { button: 'middle' });

  await waitFor(() => expect(window.bridge.requests.openWindow).toEqual([atlas, atlas]));
  await window.shownAt('/this-device/');
  expect(window.bridge.requests.open).toEqual([]);
});

const missing = localBrain(MISSING_ID, 'Lost', {
  availability: { kind: 'unavailable', reason: 'folder-missing' },
});

test('Cmd+click on the sidebar row of a brain whose folder is missing opens it in this window, as a plain click does', async () => {
  const window = await thisMacHomeWith([missing]);

  await userEvent.click(sidebarBrainRowLocator('Lost'), { modifiers: ['Meta'] });

  await window.shownAt(`/this-device/${MISSING_ID}/`);
  expect(window.bridge.requests.openWindow).toEqual([]);
});

test('a middle click on the card title of a brain whose folder is missing opens it in this window, as a plain click does', async () => {
  const window = await thisMacHomeWith([missing]);

  await userEvent.click(await cardTitle('Lost'), { button: 'middle' });

  await window.shownAt(`/this-device/${MISSING_ID}/`);
  expect(window.bridge.requests.openWindow).toEqual([]);
});
