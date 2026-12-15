import { expect, onTestFinished, test } from 'vitest';
import { installWindowControlsReserve } from './window-controls-reserve';

class FakeOverlay extends EventTarget {
  visible = true;
  area = new DOMRect(0, 0, 760, 44);
  getTitlebarAreaRect() {
    return this.area;
  }
}

function headerWindow(overlay: FakeOverlay | undefined, width: number) {
  const root = document.createElement('div');
  const trailing = document.createElement('div');
  trailing.style.marginRight = 'var(--ok-titlebar-reserve-right, 0px)';
  root.append(trailing);
  document.body.append(root);
  onTestFinished(() => root.remove());
  const resizes = new EventTarget();
  const host = {
    navigator: { windowControlsOverlay: overlay },
    innerWidth: width,
    document: { documentElement: root },
    addEventListener: resizes.addEventListener.bind(resizes),
  };
  const resize = (nextWidth: number) => {
    host.innerWidth = nextWidth;
    resizes.dispatchEvent(new Event('resize'));
  };
  return { host, resize, reserve: () => getComputedStyle(trailing).marginRight };
}

test('the trailing controls keep clear of window controls whose geometry arrives after layout', () => {
  const overlay = new FakeOverlay();
  const view = headerWindow(overlay, 760);
  onTestFinished(installWindowControlsReserve(view.host));
  expect(view.reserve()).toBe('0px');

  overlay.area = new DOMRect(0, 0, 647, 44);
  overlay.dispatchEvent(new Event('geometrychange'));

  expect(view.reserve()).toBe('113px');
});

test('the reserve follows a resize and drops to zero when the overlay hides', () => {
  const overlay = new FakeOverlay();
  overlay.area = new DOMRect(0, 0, 647, 44);
  const view = headerWindow(overlay, 760);
  onTestFinished(installWindowControlsReserve(view.host));
  expect(view.reserve()).toBe('113px');

  overlay.area = new DOMRect(0, 0, 1294, 44);
  view.resize(1520);
  expect(view.reserve()).toBe('226px');

  overlay.visible = false;
  overlay.dispatchEvent(new Event('geometrychange'));
  expect(view.reserve()).toBe('0px');
});

test('a window without a controls overlay gets no reserve written', () => {
  const view = headerWindow(undefined, 760);
  onTestFinished(installWindowControlsReserve(view.host));
  expect(
    view.host.document.documentElement.style.getPropertyValue('--ok-titlebar-reserve-right'),
  ).toBe('');
});
