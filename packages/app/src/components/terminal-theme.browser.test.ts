import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { computeLiveXtermTheme, liveTokenReaderForEpoch } from './terminal-theme';

const TOKEN = '--background';
const INITIAL = '#123456ff';
const UPDATED = '#abcdefff';

beforeEach(({ onTestFinished }) => {
  const originalStyle = document.body.style.cssText;
  document.body.style.setProperty(TOKEN, INITIAL);
  onTestFinished(() => {
    document.body.style.cssText = originalStyle;
  });
});

describe('computeLiveXtermTheme default token reader', () => {
  it('attaches every probe before reading any of them', () => {
    const originalSpans = new Set(document.body.querySelectorAll('span'));
    const attachedAtRead: number[] = [];
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      attachedAtRead.push(
        [...document.body.querySelectorAll('span')].filter((span) => !originalSpans.has(span))
          .length,
      );
      return real(element, pseudo);
    });
    onTestFinished(() => spy.mockRestore());

    expect(computeLiveXtermTheme('dark').background).toBe(INITIAL);
    expect(attachedAtRead.length).toBeGreaterThan(1);
    expect(attachedAtRead[0]).toBe(attachedAtRead.length);
    expect(new Set(attachedAtRead).size).toBe(1);
  });

  it('removes every probe once the batch is read', () => {
    const originalChildren = [...document.body.children];
    expect(computeLiveXtermTheme('dark').background).toBe(INITIAL);
    expect([...document.body.children]).toEqual(originalChildren);
  });

  it('shares one token read across terminal consumers in a frame', async () => {
    let reads = 0;
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      reads += 1;
      return real(element, pseudo);
    });
    onTestFinished(() => spy.mockRestore());

    const reader = liveTokenReaderForEpoch(10_001);
    expect(computeLiveXtermTheme('dark', reader).background).toBe(INITIAL);
    const readsForFrame = reads;
    expect(readsForFrame).toBeGreaterThan(0);
    document.body.style.setProperty(TOKEN, UPDATED);
    expect(computeLiveXtermTheme('dark', liveTokenReaderForEpoch(10_001)).background).toBe(INITIAL);
    expect(reads).toBe(readsForFrame);

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(computeLiveXtermTheme('dark', liveTokenReaderForEpoch(10_001)).background).toBe(UPDATED);
    expect(reads).toBeGreaterThan(readsForFrame);
    const readsAfterFrame = reads;

    document.body.style.setProperty(TOKEN, INITIAL);
    expect(computeLiveXtermTheme('dark', liveTokenReaderForEpoch(10_002)).background).toBe(INITIAL);
    expect(reads).toBeGreaterThan(readsAfterFrame);
  });
});
