import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { brainLinkMarker, watchNewWindowGestures } from './new-window-gesture';

const BRAIN_ID =
  parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69') ??
  expect.unreachable('the brain id parses');

interface SeenClick {
  readonly modified: boolean;
  readonly button: number;
  readonly defaultPrevented: boolean;
}

afterEach(() => {
  document.body.replaceChildren();
});

function desktopWindowWatching() {
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  onTestFinished(watchNewWindowGestures(document));
  return bridge;
}

function linkTo(href: string, name: string, parent: HTMLElement = document.body) {
  const link = document.createElement('a');
  link.href = href;
  link.textContent = name;
  parent.append(link);
  const seen: SeenClick[] = [];
  const record = (event: MouseEvent) => {
    seen.push({
      modified: event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
      button: event.button,
      defaultPrevented: event.defaultPrevented,
    });
    event.preventDefault();
  };
  link.addEventListener('click', record);
  link.addEventListener('auxclick', record);
  return { link, seen };
}

test("a modified or middle click on an in-app link runs that link's own plain-click handler, and asks for no window", async () => {
  const bridge = desktopWindowWatching();
  const { link, seen } = linkTo('/acme/settings', 'Settings');

  await userEvent.click(link, { modifiers: ['Meta'] });
  await userEvent.click(link, { button: 'middle' });

  expect(seen).toEqual([
    { modified: false, button: 0, defaultPrevented: false },
    { modified: false, button: 0, defaultPrevented: false },
  ]);
  expect(bridge.requests.openWindow).toEqual([]);
});

test('a modified or middle click on a marked brain link opens that brain in a new window, and the link sees no click', async () => {
  const bridge = desktopWindowWatching();
  const { link, seen } = linkTo('/this-device/x/', 'Atlas');
  for (const [name, value] of Object.entries(
    brainLinkMarker({ host: 'device', brainId: BRAIN_ID }),
  ))
    link.setAttribute(name, value);

  await userEvent.click(link, { modifiers: ['Shift'] });
  await userEvent.click(link, { button: 'middle' });

  expect(seen).toEqual([]);
  expect(bridge.requests.openWindow).toEqual([
    { brain: { host: 'device', brainId: BRAIN_ID } },
    { brain: { host: 'device', brainId: BRAIN_ID } },
  ]);
});

test('a Ctrl+click as Windows and Linux send it, a click with only Ctrl held, on a marked brain link opens that brain in a new window', () => {
  const bridge = desktopWindowWatching();
  const { link, seen } = linkTo('/this-device/x/', 'Atlas');
  for (const [name, value] of Object.entries(
    brainLinkMarker({ host: 'device', brainId: BRAIN_ID }),
  ))
    link.setAttribute(name, value);

  link.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      ctrlKey: true,
    }),
  );

  expect(seen).toEqual([]);
  expect(bridge.requests.openWindow).toEqual([{ brain: { host: 'device', brainId: BRAIN_ID } }]);
});

test('a plain click on an in-app link is left to the link', async () => {
  const bridge = desktopWindowWatching();
  const { link, seen } = linkTo('/acme/settings', 'Settings');

  await userEvent.click(link);

  expect(seen).toEqual([{ modified: false, button: 0, defaultPrevented: false }]);
  expect(bridge.requests.openWindow).toEqual([]);
});

test('a modified or middle click on a link to an outside address is left alone', async () => {
  const bridge = desktopWindowWatching();
  const { link, seen } = linkTo('https://example.com/pricing', 'Pricing');

  await userEvent.click(link, { modifiers: ['Meta'] });
  await userEvent.click(link, { button: 'middle' });

  expect(seen).toEqual([
    { modified: true, button: 0, defaultPrevented: false },
    { modified: false, button: 1, defaultPrevented: false },
  ]);
  expect(bridge.requests.openWindow).toEqual([]);
});

test("a modified or middle click on a link inside a document reaches the document's own handler untouched", async () => {
  const bridge = desktopWindowWatching();
  const editor = document.createElement('div');
  editor.className = 'ProseMirror';
  document.body.append(editor);
  const { link, seen } = linkTo('#/notes/plan', 'Plan', editor);

  await userEvent.click(link, { modifiers: ['Meta'] });
  await userEvent.click(link, { button: 'middle' });

  expect(seen).toEqual([
    { modified: true, button: 0, defaultPrevented: false },
    { modified: false, button: 1, defaultPrevented: false },
  ]);
  expect(bridge.requests.openWindow).toEqual([]);
});
