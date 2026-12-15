import { afterEach, beforeEach, expect, test } from 'vitest';
import { installThemeColorMeta } from './theme-color-meta';

let uninstall: () => void = () => {};
let meta: HTMLMetaElement;
let manifest: HTMLLinkElement;

beforeEach(() => {
  meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#ffffff';
  document.head.appendChild(meta);
  manifest = document.createElement('link');
  manifest.rel = 'manifest';
  manifest.setAttribute('href', '/manifest.webmanifest');
  document.head.appendChild(manifest);
});

afterEach(() => {
  uninstall();
  meta.remove();
  manifest.remove();
  document.documentElement.className = '';
  document.documentElement.style.removeProperty('--sidebar');
});

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const manifestColor = () => new URL(manifest.href).searchParams.get('color');

test('paints the status bar with the app chrome color, not the OS scheme', () => {
  document.documentElement.style.setProperty('--sidebar', '#171717');
  uninstall = installThemeColorMeta();
  expect(meta.content).toBe('#171717');
});

test('asks the installed app manifest for the app chrome color', () => {
  document.documentElement.style.setProperty('--sidebar', '#171717');
  uninstall = installThemeColorMeta();
  expect(new URL(manifest.href).pathname).toBe('/manifest.webmanifest');
  expect(manifestColor()).toBe('#171717');
});

test('follows a theme switch made inside the app', async () => {
  document.documentElement.style.setProperty('--sidebar', '#fafafa');
  uninstall = installThemeColorMeta();
  expect(meta.content).toBe('#fafafa');
  expect(manifestColor()).toBe('#fafafa');

  document.documentElement.style.setProperty('--sidebar', '#171717');
  document.documentElement.classList.add('dark');
  await expect.poll(() => meta.content).toBe('#171717');
  await expect.poll(manifestColor).toBe('#171717');
});

test('moves the manifest only once a theme crossfade settles', async () => {
  try {
    CSS.registerProperty({
      name: '--sidebar',
      syntax: '<color>',
      inherits: true,
      initialValue: 'transparent',
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'InvalidModificationError')) throw error;
  }
  const fade = document.createElement('style');
  fade.textContent = ':root { transition: --sidebar 300ms linear; }';
  document.head.appendChild(fade);
  try {
    document.documentElement.style.setProperty('--sidebar', '#ffffff');
    uninstall = installThemeColorMeta();
    expect(manifestColor()).toBe('#ffffff');

    const metaColors = new Set<string>();
    const manifestColors = new Set<string>();
    const watcher = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target === meta) metaColors.add(meta.content);
        const color = manifestColor();
        if (record.target === manifest && color) manifestColors.add(color);
      }
    });
    watcher.observe(meta, { attributes: true });
    watcher.observe(manifest, { attributes: true });

    document.documentElement.style.setProperty('--sidebar', '#000000');
    document.documentElement.classList.add('dark');
    await expect.poll(() => meta.content, { timeout: 2000 }).toBe('#000000');
    await expect.poll(manifestColor, { timeout: 2000 }).toBe('#000000');
    watcher.disconnect();

    expect(metaColors.size).toBeGreaterThan(2);
    expect([...manifestColors]).toStrictEqual(['#000000']);
  } finally {
    fade.remove();
  }
});

test('stops following the theme once uninstalled', async () => {
  document.documentElement.style.setProperty('--sidebar', '#fafafa');
  installThemeColorMeta()();

  document.documentElement.style.setProperty('--sidebar', '#171717');
  document.documentElement.classList.add('dark');
  await nextFrame();
  await nextFrame();
  expect(meta.content).toBe('#fafafa');
  expect(manifestColor()).toBe('#fafafa');
});
