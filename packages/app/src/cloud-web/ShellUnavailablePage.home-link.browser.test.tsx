import { screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

afterEach(cleanupCloudWeb);

async function openRecoveryLink(href: '/' | '/acme' = '/acme') {
  await page.viewport(1280, 800);
  const path = '/acme/no-such-brain/';
  let releaseWorkspaces: (() => void) | undefined;
  const shell = renderCloudWebAt(
    path,
    { workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }] },
    undefined,
    (fake) => {
      if (href === '/') {
        const workspaces = fake.hold('workspaces.list');
        onTestFinished(workspaces.release);
        releaseWorkspaces = workspaces.release;
      }
    },
  );
  await shell.shownAt(path);
  const link = await screen.findByRole('link', { name: 'Go to Home', exact: true });
  await expect.element(link).toHaveAttribute('href', href);
  return { shell, link, releaseWorkspaces };
}

test('Go to Home marks only the displayed page as current', async () => {
  const { shell, link } = await openRecoveryLink();
  const recoveryCurrent = link.getAttribute('aria-current');

  await userEvent.click(link);
  await shell.shownAt('/acme');
  const navigation = await screen.findByRole('navigation', { name: 'Workspace' });
  const home = within(navigation).getByRole('link', { name: 'Home', exact: true });
  await expect.element(home).toHaveAttribute('aria-current', 'page');
  expect(recoveryCurrent, 'current-page marker on the recovery link').toBeNull();
});

function focusRegion(link: HTMLElement) {
  const frame = window.frameElement;
  if (frame === null) throw new Error('The browser test iframe is missing');
  const frameRect = frame.getBoundingClientRect();
  const { left, top, right, bottom } = link.getBoundingClientRect();
  const scaleX = frameRect.width / window.innerWidth;
  const scaleY = frameRect.height / window.innerHeight;
  const frameX = frameRect.x + window.parent.scrollX;
  const frameY = frameRect.y + window.parent.scrollY;
  const x = Math.floor(frameX + (left - 4) * scaleX);
  const y = Math.floor(frameY + (top - 4) * scaleY);
  return {
    x,
    y,
    width: Math.ceil(frameX + (right + 4) * scaleX) - x,
    height: Math.ceil(frameY + (bottom + 4) * scaleY) - y,
    scale: 1,
  };
}

async function readPixels(clip: ReturnType<typeof focusRegion>) {
  const { data } = await cdp().send('Page.captureScreenshot', {
    clip,
    format: 'png',
    captureBeyondViewport: false,
  });
  const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('Could not decode the Chromium screenshot');
    context.drawImage(bitmap, 0, 0);
    const { data: pixels } = context.getImageData(0, 0, canvas.width, canvas.height);
    const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
    expect(
      rgba.some((pixel) => pixel !== 0),
      'Chromium screenshot contains pixels',
    ).toBe(true);
    return rgba;
  } finally {
    bitmap.close();
  }
}

function changedPixels(before: Uint32Array, after: Uint32Array) {
  expect(after.length).toBe(before.length);
  return after.reduce((count, pixel, index) => count + Number(pixel !== before[index]), 0);
}

test.for([
  { scheme: 'light', href: '/acme', label: 'in forced light colours' },
  { scheme: 'dark', href: '/acme', label: 'in forced dark colours' },
  { scheme: 'light', href: '/', label: 'in forced light colours while loading' },
  { scheme: 'dark', href: '/', label: 'in forced dark colours while loading' },
] as const)('Go to Home paints keyboard focus $label', async ({ scheme, href }, { signal }) => {
  const { link, releaseWorkspaces } = await openRecoveryLink(href);
  signal.throwIfAborted();
  link.style.transitionProperty = 'none';
  const heading = within(screen.getByRole('main')).getByRole('heading', { level: 1 });
  const root = document.documentElement;
  const wasDark = root.classList.contains('dark');
  onTestFinished(async () => {
    root.classList.toggle('dark', wasDark);
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  root.classList.toggle('dark', scheme === 'dark');
  await document.fonts.ready;
  signal.throwIfAborted();
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });

  const clip = focusRegion(link);
  async function capture(focused: boolean) {
    signal.throwIfAborted();
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'forced-colors', value: 'active' },
        { name: 'prefers-color-scheme', value: scheme },
      ],
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    signal.throwIfAborted();
    const verifyCaptureState = () => {
      expect(matchMedia('(forced-colors: active)').matches).toBe(true);
      expect(matchMedia(`(prefers-color-scheme: ${scheme})`).matches).toBe(true);
      expect(document.activeElement).toBe(focused ? link : document.body);
      expect(link.matches(':focus-visible')).toBe(focused);
      expect(link.matches(':hover')).toBe(false);
      expect(focusRegion(link)).toEqual(clip);
    };
    verifyCaptureState();
    const pixels = await readPixels(clip);
    signal.throwIfAborted();
    verifyCaptureState();
    return pixels;
  }

  heading.blur();
  const rest = await capture(false);
  link.focus();
  await userEvent.tab({ shift: true });
  expect(document.activeElement).not.toBe(link);
  await userEvent.tab();
  const focused = [await capture(true)];
  if (releaseWorkspaces) {
    releaseWorkspaces();
    await expect.element(link).toHaveAttribute('href', '/acme');
    focused.push(await capture(true));
  }
  link.blur();
  const blurred = await capture(false);

  const unfocusedDifference = changedPixels(rest, blurred);
  for (const pixels of focused) {
    expect(changedPixels(rest, pixels)).toBeGreaterThan(unfocusedDifference);
    expect(changedPixels(blurred, pixels)).toBeGreaterThan(unfocusedDifference);
  }
});
