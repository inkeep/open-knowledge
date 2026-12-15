import { act, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { computeLiveXtermTheme } from '@/components/terminal-theme';
import { Input } from '@/components/ui/input';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AccountPreferencesSection } from '@/settings/sections/AccountPreferencesSection';

const root = document.documentElement;

function rootTransitions(element: Element = root): CSSTransition[] {
  return element.getAnimations().filter((animation) => animation instanceof CSSTransition);
}

function onTransition(
  property: string,
  signal: AbortSignal,
  run: (animation: CSSTransition) => void,
) {
  root.addEventListener(
    'transitionrun',
    (event) => {
      if (event.target !== root || event.propertyName !== property) return;
      const animation = rootTransitions().find((item) => item.transitionProperty === property);
      if (animation !== undefined) run(animation);
    },
    { signal },
  );
}

function observeFade<T>(property: string, read: () => T, signal: AbortSignal) {
  const frames: { duration: number; start: T; midpoint: T; finished: Promise<boolean> }[] = [];
  onTransition(property, signal, (animation) => {
    const duration = animation.effect?.getComputedTiming().activeDuration;
    assert(typeof duration === 'number', `Expected a time-based transition for ${property}`);
    const time = animation.currentTime;
    animation.currentTime = 0;
    const start = read();
    animation.currentTime = duration / 2;
    frames.push({
      duration,
      start,
      midpoint: read(),
      finished: animation.finished.then(
        () => true,
        () => false,
      ),
    });
    animation.currentTime = time;
  });
  return frames;
}

async function expectInterpolation<T>(
  frames: readonly { duration: number; start: T; midpoint: T; finished: Promise<boolean> }[],
  before: T,
  after: T,
) {
  expect(frames).toHaveLength(1);
  const [fade] = frames;
  assert(fade);
  expect(fade.duration).toBe(200);
  expect(fade.start).toEqual(before);
  expect(fade.midpoint).not.toEqual(before);
  expect(fade.midpoint).not.toEqual(after);
  expect(after).not.toEqual(before);
  await expect(fade.finished).resolves.toBe(true);
  return fade;
}

function mountPreferences(colorThemeLight: string, children?: ReactNode) {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <AccountPreferencesSection
          location="Preferences"
          open={() => {}}
          unavailable={() => null}
        />
        {children}
      </ShellAccountSettings>
    ),
    {
      settings: {
        'appearance.theme': 'light',
        'appearance.colorThemeLight': colorThemeLight,
        'appearance.language': 'en',
      },
    },
  );
}

const gallery = () => screen.findByRole('button', { name: 'Change color themes' });
const lightPalette = (label: string) =>
  screen.findByRole('button', { name: `Use ${label} for the active light mode` });

async function motion(value: 'reduce' | 'no-preference') {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

beforeEach(async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await motion('no-preference');
});

function probe(style: string): HTMLDivElement {
  const element = document.createElement('div');
  element.style.cssText = style;
  document.body.append(element);
  onTestFinished(() => element.remove());
  return element;
}

test('the gallery fades between two dark palettes and persists the last selection', async ({
  signal,
}) => {
  const surface = probe('background-color: var(--background)');
  const background = () => getComputedStyle(surface).backgroundColor;
  const selection = () => computeLiveXtermTheme('dark').selectionBackground;
  const backgroundFrames = observeFade('--background', background, signal);
  const selectionFrames = observeFade('--selection-soft', selection, signal);
  const startupTransitions: string[] = [];
  const startup = new AbortController();
  root.addEventListener(
    'transitionrun',
    (event) => {
      if (event.target === root && event.propertyName.startsWith('--')) {
        startupTransitions.push(event.propertyName);
      }
    },
    { signal: AbortSignal.any([signal, startup.signal]) },
  );

  const settings = mountPreferences('dracula');
  await vi.waitFor(() => expect(root).toHaveAttribute('data-color-theme', 'dracula'));
  await settings.user.click(await gallery());
  const beforeBackground = background();
  const beforeSelection = selection();
  expect(beforeBackground).toBe('rgb(40, 42, 54)');
  startup.abort();
  expect(startupTransitions).toEqual([]);

  await settings.user.click(await lightPalette('Monokai'));
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('data-color-theme', 'monokai');
    expect(background()).toBe('rgb(39, 40, 34)');
    expect(rootTransitions()).toEqual([]);
  });

  await expectInterpolation(backgroundFrames, beforeBackground, background());
  const afterSelection = selection();
  const selectionFade = await expectInterpolation(selectionFrames, beforeSelection, afterSelection);
  for (const color of [
    beforeSelection,
    selectionFade.start,
    selectionFade.midpoint,
    afterSelection,
  ]) {
    expect(color).toMatch(/^#[0-9a-f]{8}$/);
  }
  expect(root).toHaveClass('dark');
  await settings.settled();
  expect(
    (await settings.fake.accountSettings()).settings['appearance.colorThemeLight']?.value,
  ).toBe('monokai');
});

test('the gallery retargets an in-flight fade and switches immediately with reduced motion', async ({
  signal,
}) => {
  const settings = mountPreferences('dracula');
  const trigger = await gallery();
  await settings.user.click(trigger);
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('data-color-theme', 'dracula');
    expect(rootTransitions()).toEqual([]);
  });
  const fades: CSSTransition[] = [];
  onTransition('--background', signal, (animation) => {
    if (fades.length === 0) {
      animation.pause();
      animation.currentTime = 100;
    }
    fades.push(animation);
  });
  onTestFinished(() => {
    for (const animation of fades) animation.cancel();
  });

  await settings.user.click(await lightPalette('Monokai'));
  await vi.waitFor(() => expect(fades[0]?.playState).toBe('paused'));
  await settings.user.click(await lightPalette('Gruvbox'));
  await vi.waitFor(() => {
    expect(fades).toHaveLength(2);
    expect(fades[0]?.playState).toBe('idle');
    expect(root).toHaveAttribute('data-color-theme', 'gruvbox');
    expect(getComputedStyle(root).getPropertyValue('--background')).toBe('rgb(40, 40, 40)');
    expect(rootTransitions()).toEqual([]);
  });
  await settings.settled();
  expect(
    (await settings.fake.accountSettings()).settings['appearance.colorThemeLight']?.value,
  ).toBe('gruvbox');

  await motion('reduce');
  const monokai = await lightPalette('Monokai');
  trigger.focus();
  expect(trigger).toHaveFocus();
  const transform = getComputedStyle(trigger).transform;
  act(() => monokai.click());
  await vi.waitFor(() => expect(root).toHaveAttribute('data-color-theme', 'monokai'));
  expect(fades).toHaveLength(2);
  expect(rootTransitions()).toEqual([]);
  expect(trigger).toHaveFocus();
  expect(getComputedStyle(trigger).transform).toBe(transform);
  await settings.settled();
  expect(
    (await settings.fake.accountSettings()).settings['appearance.colorThemeLight']?.value,
  ).toBe('monokai');
});

test('switching the default modes fades the surface and preserves the caret and other transitions', async ({
  signal,
}) => {
  const settings = mountPreferences('default', <Input aria-label="Draft" defaultValue="theme" />);
  const dark = await screen.findByRole('radio', { name: 'Dark' });
  const light = screen.getByRole('radio', { name: 'Light' });
  await vi.waitFor(() => {
    expect(root).toHaveClass('light');
    expect(root).not.toHaveAttribute('data-color-theme');
    expect(rootTransitions()).toEqual([]);
  });

  expect(getComputedStyle(root).getPropertyValue('--radius').trim()).toBe('0.625rem');
  expect(getComputedStyle(light).borderRadius).not.toBe('0px');
  const draft = screen.getByRole<HTMLInputElement>('textbox', { name: 'Draft' });
  draft.focus();
  draft.setSelectionRange(2, 2);
  expect(draft).toHaveFocus();

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const paint = canvas.getContext('2d', { willReadFrequently: true });
  assert(paint);
  const surface = () => {
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = getComputedStyle(document.body).backgroundColor;
    paint.fillRect(0, 0, 1, 1);
    return Array.from(paint.getImageData(0, 0, 1, 1).data);
  };
  const before = surface();
  const fades = observeFade('--sidebar', surface, signal);
  const otherProperties = ['box-shadow', 'opacity', 'transform', 'width'];
  const child = probe(
    `color: rgb(0, 0, 0); width: 1px; opacity: 1; transform: translateX(0); box-shadow: 0 0 0 transparent;
    transition: ${[...otherProperties, 'color'].map((property) => `${property} 1s linear`).join(', ')}`,
  );
  void getComputedStyle(child).width;
  Object.assign(child.style, {
    color: 'rgb(1, 1, 1)',
    width: '2px',
    opacity: '0.5',
    transform: 'translateX(1px)',
    boxShadow: '0 0 1px black',
  });
  const running = rootTransitions(child);
  expect(running.map(({ transitionProperty }) => transitionProperty).sort()).toEqual(
    [...otherProperties, 'color'].sort(),
  );
  for (const animation of running) {
    animation.pause();
    animation.currentTime = 100;
  }

  act(() => dark.click());
  await vi.waitFor(() => {
    expect(root).toHaveClass('dark');
    expect(fades).toHaveLength(1);
    expect(rootTransitions()).toEqual([]);
    expect(root).not.toHaveAttribute('data-theme-color-fading');
  });
  await expectInterpolation(fades, before, surface());
  expect(getComputedStyle(root).getPropertyValue('--sidebar')).toBe('oklch(0.185 0 0)');
  expect(draft).toHaveFocus();
  expect(draft).toHaveValue('theme');
  expect([draft.selectionStart, draft.selectionEnd]).toEqual([2, 2]);
  expect(
    rootTransitions(child)
      .map(({ transitionProperty }) => transitionProperty)
      .sort(),
  ).toEqual(otherProperties);
  expect(computeLiveXtermTheme('dark').selectionBackground).toMatch(/^#[0-9a-f]{6}52$/);
  await settings.settled();
  expect((await settings.fake.accountSettings()).settings['appearance.theme']?.value).toBe('dark');

  await motion('reduce');
  const flash = probe('');
  const opacity = probe('opacity: 1; transition: opacity 1s linear');
  void getComputedStyle(flash).boxShadow;
  void getComputedStyle(opacity).opacity;
  act(() => light.click());
  flash.className = 'ok-landing-flash';
  opacity.style.opacity = '0.5';
  expect(rootTransitions(flash).map(({ transitionProperty }) => transitionProperty)).toContain(
    'box-shadow',
  );
  expect(rootTransitions(opacity).map(({ transitionProperty }) => transitionProperty)).toContain(
    'opacity',
  );
  await vi.waitFor(() => expect(root).toHaveClass('light'));
  expect(rootTransitions()).toEqual([]);
  expect(fades).toHaveLength(1);
  await settings.settled();
  expect((await settings.fake.accountSettings()).settings['appearance.theme']?.value).toBe('light');
});
