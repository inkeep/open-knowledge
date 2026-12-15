import { afterEach, expect, onTestFinished, test } from 'vitest';
import { subscribeColorThemeEpoch } from './color-theme-epoch';
import { SAVED_THEME_STYLE_ID } from './use-apply-config-color-theme';

const added: Element[] = [];

afterEach(() => {
  for (const element of added.splice(0)) element.remove();
});

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await nextFrame();
  await nextFrame();
}

function countSamples(): () => number {
  let samples = 0;
  const unsubscribe = subscribeColorThemeEpoch(() => {
    samples += 1;
  });
  onTestFinished(unsubscribe);
  return () => samples;
}

function addToHead<T extends Element>(element: T): T {
  added.push(element);
  document.head.append(element);
  return element;
}

function style(attributes: Record<string, string>, css: string): HTMLStyleElement {
  const element = document.createElement('style');
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.textContent = css;
  return element;
}

test("styles other than the saved theme's, added to or removed from the head, take no new theme sample", async () => {
  const samples = countSamples();
  await settle();
  const before = samples();

  const editorBase = addToHead(
    style({ 'data-tiptap-style': '' }, '.ProseMirror { position: relative; }'),
  );
  await settle();
  editorBase.remove();
  await settle();
  const other = addToHead(style({}, '.composer { --composer-height: 40px; }'));
  await settle();
  other.textContent = '.composer { --composer-height: 48px; }';
  await settle();
  other.remove();
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = 'data:text/css,';
  addToHead(link);
  await settle();
  expect(samples() - before).toBe(0);

  addToHead(style({ id: SAVED_THEME_STYLE_ID }, 'html[data-color-theme] { --desk: #101010; }'));
  await settle();
  expect(samples() - before).toBe(1);
});

test("the saved theme's style arriving, changing and leaving each take a new theme sample", async () => {
  const samples = countSamples();
  await settle();
  const before = samples();

  const saved = addToHead(
    style({ id: SAVED_THEME_STYLE_ID }, 'html[data-color-theme] { --desk: #101010; }'),
  );
  await settle();
  expect(samples() - before).toBe(1);

  saved.textContent = 'html[data-color-theme] { --desk: #202020; }';
  await settle();
  expect(samples() - before).toBe(2);

  saved.remove();
  await settle();
  expect(samples() - before).toBe(3);
});
