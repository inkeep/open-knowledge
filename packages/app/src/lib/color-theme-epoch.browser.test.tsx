import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { subscribeColorThemeEpoch, useColorThemeEpoch } from './color-theme-epoch';
import { SAVED_THEME_STYLE_ID } from './use-apply-config-color-theme';

const themeAttribute = 'data-color-theme';
const root = document.documentElement;

function Probe() {
  return <div data-testid="epoch">{useColorThemeEpoch()}</div>;
}

function epochOf(view: ReturnType<typeof render>): number {
  return Number(view.getByTestId('epoch').textContent);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await nextFrame();
  await nextFrame();
}

function countSamples(): { count: () => number; unsubscribe: () => void } {
  let samples = 0;
  const unsubscribe = subscribeColorThemeEpoch(() => {
    samples += 1;
  });
  onTestFinished(unsubscribe);
  return { count: () => samples, unsubscribe };
}

const addedToHead: Element[] = [];

afterEach(() => {
  for (const element of addedToHead.splice(0)) element.remove();
});

function addToHead<T extends Element>(element: T): T {
  addedToHead.push(element);
  document.head.append(element);
  return element;
}

function styleElement(attributes: Record<string, string>, css: string): HTMLStyleElement {
  const element = document.createElement('style');
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.textContent = css;
  return element;
}

function restoreThemeAfterTest(): void {
  const initial = root.getAttribute(themeAttribute);
  onTestFinished(() => {
    if (initial === null) root.removeAttribute(themeAttribute);
    else root.setAttribute(themeAttribute, initial);
  });
}

async function setColorThemeAndFlush(value: string): Promise<void> {
  await act(async () => {
    root.setAttribute(themeAttribute, value);
    await Promise.resolve();
    await nextFrame();
  });
}

describe('useColorThemeEpoch', () => {
  test('bumps when the data-color-theme attribute changes', async () => {
    restoreThemeAfterTest();
    const view = render(<Probe />);
    const before = epochOf(view);
    await setColorThemeAndFlush('dracula');
    expect(epochOf(view)).toBeGreaterThan(before);
  });

  test('tears the observer down when all subscribers leave and re-creates it on remount', async () => {
    restoreThemeAfterTest();
    const first = render(<Probe />);
    await setColorThemeAndFlush('dracula');
    const beforeUnmount = epochOf(first);
    first.unmount();
    await setColorThemeAndFlush('monokai');

    const second = render(<Probe />);
    expect(epochOf(second)).toBe(beforeUnmount);
    await setColorThemeAndFlush('dracula');
    expect(epochOf(second)).toBeGreaterThan(beforeUnmount);
  });

  test('ignores descendant transition events', async () => {
    const view = render(
      <>
        <Probe />
        <div data-testid="descendant" />
      </>,
    );
    const before = epochOf(view);
    const transition = () =>
      new TransitionEvent('transitionrun', { bubbles: true, propertyName: '--background' });

    await act(async () => {
      view.getByTestId('descendant').dispatchEvent(transition());
      await nextFrame();
    });
    expect(epochOf(view)).toBe(before);

    await act(async () => {
      root.dispatchEvent(transition());
      await nextFrame();
    });
    expect(epochOf(view)).toBeGreaterThan(before);
  });

  test('samples active fades and their final frame, then stops on settlement or unsubscribe', async () => {
    const style = document.createElement('style');
    style.textContent = `
      @property --background { syntax: "<color>"; inherits: true; initial-value: black; }
      :root { --background: rgb(1 2 3) !important; transition: --background 60s linear; }
      :root[data-epoch-probe] { --background: rgb(3 2 1) !important; }
    `;
    onTestFinished(() => {
      root.removeAttribute('data-epoch-probe');
      style.remove();
    });
    document.head.appendChild(style);
    expect(getComputedStyle(root).getPropertyValue('--background')).toBe('rgb(1, 2, 3)');
    root.setAttribute('data-epoch-probe', '');
    const transition = root
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === '--background',
      );
    expect(transition).toBeInstanceOf(CSSTransition);
    if (!(transition instanceof CSSTransition))
      throw new Error('Expected a theme color transition');
    onTestFinished(() => transition.cancel());
    transition.pause();
    await transition.ready;

    const samples = countSamples();

    await nextFrame();
    const first = samples.count();
    expect(first).toBeGreaterThan(0);
    await nextFrame();
    expect(samples.count()).toBeGreaterThan(first);

    const beforeSettlement = samples.count();
    transition.finish();
    await nextFrame();
    expect(samples.count()).toBe(beforeSettlement + 1);
    await nextFrame();
    expect(samples.count()).toBe(beforeSettlement + 1);

    root.dispatchEvent(new TransitionEvent('transitionrun', { propertyName: '--background' }));
    samples.unsubscribe();
    await nextFrame();
    expect(samples.count()).toBe(beforeSettlement + 1);
  });
});

describe('subscribeColorThemeEpoch and head styles', () => {
  test("styles other than the saved theme's, added to or removed from the head, take no new theme sample", async () => {
    const samples = countSamples();
    await settle();
    const before = samples.count();

    const editorBase = addToHead(
      styleElement({ 'data-tiptap-style': '' }, '.ProseMirror { position: relative; }'),
    );
    await settle();
    editorBase.remove();
    await settle();
    const other = addToHead(styleElement({}, '.composer { --composer-height: 40px; }'));
    await settle();
    other.textContent = '.composer { --composer-height: 48px; }';
    await settle();
    other.remove();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'data:text/css,';
    addToHead(link);
    await settle();
    expect(samples.count() - before).toBe(0);

    addToHead(
      styleElement({ id: SAVED_THEME_STYLE_ID }, 'html[data-color-theme] { --desk: #101010; }'),
    );
    await settle();
    expect(samples.count() - before).toBe(1);
  });

  test("the saved theme's style arriving, changing and leaving each take a new theme sample", async () => {
    const samples = countSamples();
    await settle();
    const before = samples.count();

    const saved = addToHead(
      styleElement({ id: SAVED_THEME_STYLE_ID }, 'html[data-color-theme] { --desk: #101010; }'),
    );
    await settle();
    expect(samples.count() - before).toBe(1);

    saved.textContent = 'html[data-color-theme] { --desk: #202020; }';
    await settle();
    expect(samples.count() - before).toBe(2);

    saved.remove();
    await settle();
    expect(samples.count() - before).toBe(3);
  });
});
