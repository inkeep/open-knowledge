import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { startHeadingLanding } from './heading-landing';
import {
  __resetScrollRestoreCoordination,
  getDocScrollState,
  isScrollRestoreSuppressed,
} from './scroll-restore-coordination';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  __resetScrollRestoreCoordination();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function fixture() {
  const container = document.createElement('div');
  const content = document.createElement('div');
  const target = document.createElement('h2');
  let top = 1200;
  container.append(content);
  content.append(target);
  document.body.append(container);
  container.style.cssText = 'height: 800px; overflow: auto';
  content.style.height = '6000px';
  container.getBoundingClientRect = () => ({ top: 60 }) as DOMRect;
  target.getBoundingClientRect = () =>
    ({ top: 60 + top - container.scrollTop, height: 40 }) as DOMRect;
  return {
    container,
    content,
    target,
    move: (value: number) => {
      top = value;
    },
  };
}

test('heading landing remains owned while a preceding diagram is rendering and corrects its late layout', () => {
  const { container, content, target, move } = fixture();
  const diagram = document.createElement('div');
  diagram.className = 'mermaid-rendering';
  content.prepend(diagram);
  const { accepted, landing } = startHeadingLanding(
    'heading',
    target,
    container,
    content,
    'deep-link',
  );
  expect(accepted).toBe(true);
  expect(landing).not.toBeNull();
  vi.advanceTimersByTime(1100);
  expect(isScrollRestoreSuppressed('heading')).toBe(true);
  move(1700);
  diagram.className = 'mermaid-ready';
  container.dispatchEvent(new Event('contentvisibilityautostatechange'));
  vi.advanceTimersByTime(150);
  expect(container.scrollTop).toBe(1700);
  expect(isScrollRestoreSuppressed('heading')).toBe(false);
});

test('media after the target does not delay the heading landing', () => {
  const { container, content, target } = fixture();
  const diagram = document.createElement('div');
  diagram.className = 'mermaid-rendering';
  content.append(diagram);
  startHeadingLanding('heading', target, container, content, 'outline');
  vi.advanceTimersByTime(600);
  expect(container.scrollTop).toBe(1200);
  expect(isScrollRestoreSuppressed('heading')).toBe(false);
});

function deferredImageFixture() {
  const pane = document.createElement('div');
  pane.style.cssText = 'height: 240px; overflow: clip';
  const container = document.createElement('div');
  container.style.cssText = 'height: 100%; overflow: auto';
  const content = document.createElement('div');
  const spacer = document.createElement('div');
  spacer.style.height = '12000px';
  const image = document.createElement('img');
  image.loading = 'lazy';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="96"><desc>${crypto.randomUUID()}</desc></svg>`;
  image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  const target = document.createElement('h2');
  target.textContent = 'Section heading';
  content.append(spacer, image, spacer.cloneNode(), target, spacer.cloneNode());
  container.append(content);
  pane.append(container);
  document.body.append(pane);
  return { container, content, target, image };
}

test('an outline jump settles past a deferred lazy image', async ({ onTestFinished, signal }) => {
  vi.unstubAllGlobals();
  vi.useRealTimers();

  const { container, content, target, image } = deferredImageFixture();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(image.complete).toBe(false);

  const observation = new AbortController();
  onTestFinished(() => observation.abort());
  const imageSignal = AbortSignal.any([signal, observation.signal, AbortSignal.timeout(1000)]);
  const imageEvent = new Promise<Event>((resolve) => {
    image.addEventListener('load', resolve, { once: true, signal: imageSignal });
    image.addEventListener('error', resolve, { once: true, signal: imageSignal });
    imageSignal.addEventListener('abort', resolve, { once: true });
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { accepted, landing } = startHeadingLanding(
    'heading',
    target,
    container,
    content,
    'outline',
  );
  assert.isNotNull(landing);
  onTestFinished(() => landing.cancel('superseded'));
  expect(accepted).toBe(true);
  expect(isScrollRestoreSuppressed('heading')).toBe(true);
  expect(getDocScrollState('heading')).toBeUndefined();

  const observed = await imageEvent;
  observation.abort();
  signal.throwIfAborted();
  vi.runOnlyPendingTimers();
  expect(
    getDocScrollState('heading'),
    `Image event before the quiet timer: ${observed.type}`,
  ).toBeDefined();
  expect(observed.type).toBe('load');
  expect(image.naturalHeight).toBeGreaterThan(0);
  expect(image.loading).toBe('lazy');
  expect(target.getBoundingClientRect().top).toBeCloseTo(container.getBoundingClientRect().top, 0);
});

test.for([
  { name: 'cancelling an outline jump preserves a new eager loading setting', loading: 'eager' },
  { name: 'an abandoned outline jump restores its preceding image settings', loading: 'lazy' },
])('$name', ({ loading }, { onTestFinished }) => {
  const { container, content, target, image } = deferredImageFixture();
  const authoredSizes = 'auto, 100vw';
  image.width = 120;
  image.sizes = authoredSizes;
  image.srcset = `${image.src} 120w`;
  expect(image.complete).toBe(false);

  const { accepted, landing } = startHeadingLanding(
    'heading',
    target,
    container,
    content,
    'outline',
  );
  assert.isNotNull(landing);
  onTestFinished(() => landing.cancel('superseded'));
  expect(accepted).toBe(true);
  expect(isScrollRestoreSuppressed('heading')).toBe(true);
  expect(image.loading).not.toBe('lazy');

  if (loading === 'eager') {
    image.setAttribute('loading', 'eager');
    landing.cancel('user-scroll');
  }
  vi.runOnlyPendingTimers();

  expect(isScrollRestoreSuppressed('heading')).toBe(false);
  expect(getDocScrollState('heading')).toBeUndefined();
  expect(image.getAttribute('loading')).toBe(loading);
  expect(image.sizes).toBe(authoredSizes);
});

test('an unresolved target releases ownership at the existing bounded deadline', () => {
  const { container, content, target } = fixture();
  target.remove();
  startHeadingLanding('heading', target, container, content, 'deep-link');
  vi.advanceTimersByTime(2000);
  expect(isScrollRestoreSuppressed('heading')).toBe(false);
  expect(container.scrollTop).toBe(0);
});
