import { act, cleanup, render } from '@testing-library/react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { THEME_COLOR_PROPERTIES } from './theme-color-properties';
import {
  armThemeColorTransitions,
  TRANSITION_ATTRIBUTE,
  TRANSITION_FADING_ATTRIBUTE,
  TRANSITION_STYLE_ID,
  useThemeColorTransitions,
} from './theme-color-transitions';

function reloadThemeTransitions(): Promise<typeof import('./theme-color-transitions')> {
  return import(/* @vite-ignore */ `./theme-color-transitions.ts?instance=${crypto.randomUUID()}`);
}

function createThemeDocument() {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const doc = frame.contentDocument;
  const view = doc?.defaultView;
  assert(doc && view, 'the test frame has a document and window');
  return { doc, view };
}

function activeRootFade(document: Document): void {
  Object.defineProperty(document.documentElement, 'getAnimations', {
    value: () => [{ transitionProperty: '--background' }],
  });
}

describe('theme color transitions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute(TRANSITION_ATTRIBUTE);
    document.documentElement.removeAttribute(TRANSITION_FADING_ATTRIBUTE);
    document.documentElement.removeAttribute('data-color-theme');
    document.getElementById(TRANSITION_STYLE_ID)?.remove();
  });

  test('leaves the document instant when typed property registration is unavailable', () => {
    const { doc: alternateDocument, view } = createThemeDocument();
    Object.defineProperty(view, 'CSS', { value: {} });

    expect(armThemeColorTransitions(alternateDocument)).toBe(false);
    expect(alternateDocument.documentElement.hasAttribute(TRANSITION_ATTRIBUTE)).toBe(false);
    expect(alternateDocument.getElementById(TRANSITION_STYLE_ID)).toBeNull();
  });

  test('reports a registration failure from the animation frame', async () => {
    const reloaded = await reloadThemeTransitions();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('CSS', {
      registerProperty: () => {
        throw new DOMException('invalid syntax', 'SyntaxError');
      },
    });

    function ReadyProbe() {
      reloaded.useThemeColorTransitions(true);
      return null;
    }

    render(<ReadyProbe />);
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'theme-color-transitions-arm-failed',
        error: 'invalid syntax',
      }),
    );
  });

  test('arms every semantic token only after readiness', async () => {
    const registerProperty = vi.fn();
    vi.stubGlobal('CSS', { registerProperty });
    const fresh = await reloadThemeTransitions();
    expect(fresh.useThemeColorTransitions).not.toBe(useThemeColorTransitions);

    function ReadyProbe({ ready }: { ready: boolean }) {
      fresh.useThemeColorTransitions(ready);
      return null;
    }

    const view = render(<ReadyProbe ready={false} />);
    expect(registerProperty).not.toHaveBeenCalled();
    expect(document.documentElement.hasAttribute(TRANSITION_ATTRIBUTE)).toBe(false);

    view.rerender(<ReadyProbe ready />);
    expect(registerProperty).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(registerProperty).toHaveBeenCalledTimes(THEME_COLOR_PROPERTIES.length);
    expect(THEME_COLOR_PROPERTIES).not.toContain('--radius');
    expect(document.documentElement.hasAttribute(TRANSITION_ATTRIBUTE)).toBe(true);
    expect(document.getElementById(TRANSITION_STYLE_ID)?.textContent).toContain(
      '--ansi-bright-white 200ms ease-out',
    );
    expect(document.getElementById(TRANSITION_STYLE_ID)?.textContent).toContain(
      '--sidebar-primary 200ms ease-out',
    );
  });

  test('accepts duplicate typed property registration after a module reload', async () => {
    const { doc: alternateDocument, view } = createThemeDocument();
    for (const name of THEME_COLOR_PROPERTIES) {
      view.CSS.registerProperty({ name, syntax: '<color>', inherits: true, initialValue: 'red' });
    }
    const registerProperty = vi.spyOn(view.CSS, 'registerProperty');
    const reloaded = await reloadThemeTransitions();
    expect(reloaded.armThemeColorTransitions(alternateDocument)).toBe(true);
    expect(registerProperty).toHaveBeenCalledTimes(THEME_COLOR_PROPERTIES.length);
    expect(alternateDocument.documentElement.hasAttribute(TRANSITION_ATTRIBUTE)).toBe(true);
  });

  test('does not add a second guard after a module reload', async () => {
    const { doc, view } = createThemeDocument();
    const registerProperty = vi.spyOn(view.CSS, 'registerProperty');
    const observe = vi.spyOn(view.MutationObserver.prototype, 'observe');

    expect(armThemeColorTransitions(doc)).toBe(true);
    const reloaded = await reloadThemeTransitions();
    expect(reloaded.armThemeColorTransitions).not.toBe(armThemeColorTransitions);

    expect(reloaded.armThemeColorTransitions(doc)).toBe(true);
    expect(registerProperty).toHaveBeenCalledTimes(THEME_COLOR_PROPERTIES.length);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  test('cancels descendant color transitions while preserving shadow geometry and transforms', async () => {
    const { doc: fadeDocument } = createThemeDocument();
    activeRootFade(fadeDocument);
    expect(armThemeColorTransitions(fadeDocument)).toBe(true);

    const child = fadeDocument.createElement('div');
    const color = { transitionProperty: 'background-color', cancel: vi.fn() };
    const decoration = { transitionProperty: 'text-decoration-color', cancel: vi.fn() };
    const gradient = { transitionProperty: '--tw-gradient-from', cancel: vi.fn() };
    const shadow = { transitionProperty: 'box-shadow', cancel: vi.fn() };
    const transform = { transitionProperty: 'transform', cancel: vi.fn() };
    Object.defineProperty(child, 'getAnimations', {
      value: () => [color, decoration, gradient, shadow, transform],
    });
    fadeDocument.body.appendChild(child);

    await act(async () => {
      fadeDocument.documentElement.setAttribute('data-color-theme', 'dracula');
      await Promise.resolve();
    });
    expect(fadeDocument.documentElement.hasAttribute(TRANSITION_FADING_ATTRIBUTE)).toBe(true);

    child.dispatchEvent(
      new TransitionEvent('transitionrun', { bubbles: true, propertyName: 'background-color' }),
    );

    expect(color.cancel).toHaveBeenCalledOnce();
    expect(decoration.cancel).toHaveBeenCalledOnce();
    expect(gradient.cancel).toHaveBeenCalledOnce();
    expect(shadow.cancel).not.toHaveBeenCalled();
    expect(transform.cancel).not.toHaveBeenCalled();
    child.remove();
  });

  test('cancels color transitions already running when the theme mutation settles', async () => {
    const { doc: fadeDocument } = createThemeDocument();
    activeRootFade(fadeDocument);
    expect(armThemeColorTransitions(fadeDocument)).toBe(true);

    const child = fadeDocument.createElement('div');
    const color = {
      transitionProperty: 'background-color',
      effect: { target: child },
      cancel: vi.fn(),
    };
    const shadow = {
      transitionProperty: 'box-shadow',
      effect: { target: child },
      cancel: vi.fn(),
    };
    Object.defineProperty(fadeDocument, 'getAnimations', { value: () => [color, shadow] });
    fadeDocument.body.appendChild(child);

    await act(async () => {
      fadeDocument.documentElement.setAttribute('data-color-theme', 'dracula');
      await Promise.resolve();
    });

    expect(color.cancel).toHaveBeenCalledOnce();
    expect(shadow.cancel).not.toHaveBeenCalled();
    child.remove();
  });

  test('clears the guard immediately when the root remains instant', async () => {
    const { doc: fadeDocument } = createThemeDocument();
    expect(armThemeColorTransitions(fadeDocument)).toBe(true);

    await act(async () => {
      fadeDocument.documentElement.setAttribute('data-color-theme', 'dracula');
      await Promise.resolve();
    });

    expect(fadeDocument.documentElement.hasAttribute(TRANSITION_FADING_ATTRIBUTE)).toBe(false);
  });

  test('ignores idempotent root attribute writes', async () => {
    const { doc: fadeDocument } = createThemeDocument();
    fadeDocument.documentElement.setAttribute('data-color-theme', 'dracula');
    activeRootFade(fadeDocument);
    const getAnimations = vi.fn(() => []);
    Object.defineProperty(fadeDocument, 'getAnimations', { value: getAnimations });
    expect(armThemeColorTransitions(fadeDocument)).toBe(true);

    await act(async () => {
      fadeDocument.documentElement.setAttribute('data-color-theme', 'dracula');
      await Promise.resolve();
    });

    expect(fadeDocument.documentElement.hasAttribute(TRANSITION_FADING_ATTRIBUTE)).toBe(false);
    expect(getAnimations).not.toHaveBeenCalled();
  });

  test('surfaces registration failures other than duplicate registration', () => {
    const { doc, view } = createThemeDocument();
    vi.spyOn(view.CSS, 'registerProperty').mockImplementation(() => {
      throw new view.DOMException('invalid syntax', 'SyntaxError');
    });

    expect(() => armThemeColorTransitions(doc)).toThrow('invalid syntax');
  });
});
