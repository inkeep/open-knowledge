import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { AssetPreview } = await import('@/components/AssetPreview');
const { Video } = await import('@/editor/components/Video');
const { Audio } = await import('@/editor/components/Audio');

const T0 = Date.UTC(2026, 8, 23, 12, 0, 0);
const YOUNG = 44 * 60_000 - 1;
const OLD = 44 * 60_000;

interface MediaState {
  currentTime: number;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  buffered: Array<[number, number]>;
  loads: number;
}

function fakeMedia(element: HTMLMediaElement, initial: Partial<MediaState> = {}): MediaState {
  const state: MediaState = {
    currentTime: 0,
    paused: true,
    seeking: false,
    readyState: 4,
    buffered: [],
    loads: 0,
    ...initial,
  };
  Object.defineProperties(element, {
    currentTime: {
      configurable: true,
      get: () => state.currentTime,
      set: (value: number) => {
        state.currentTime = value;
      },
    },
    paused: { configurable: true, get: () => state.paused },
    seeking: { configurable: true, get: () => state.seeking },
    readyState: { configurable: true, get: () => state.readyState },
    buffered: {
      configurable: true,
      get: () => ({
        length: state.buffered.length,
        start: (index: number) => state.buffered[index]?.[0] ?? Number.NaN,
        end: (index: number) => state.buffered[index]?.[1] ?? Number.NaN,
      }),
    },
    load: {
      configurable: true,
      value: () => {
        state.loads++;
        state.currentTime = 0;
        state.paused = true;
      },
    },
    play: {
      configurable: true,
      value: () => {
        state.paused = false;
        return Promise.resolve();
      },
    },
    pause: {
      configurable: true,
      value: () => {
        state.paused = true;
      },
    },
  });
  return state;
}

interface Player {
  name: string;
  tag: 'video' | 'audio';
  src: string;
  element: ReactElement;
  giveUpNotice: string;
}

const players: Player[] = [
  {
    name: 'editor video',
    tag: 'video',
    src: '/v1/brains/p1/assets/download?path=%2Fdocs%2Fclip.mp4',
    element: <Video src="/docs/clip.mp4" />,
    giveUpNotice: "alert: Couldn't load this media.Retry",
  },
  {
    name: 'editor audio',
    tag: 'audio',
    src: '/v1/brains/p1/assets/download?path=%2Fdocs%2Fclip.mp3',
    element: <Audio src="/docs/clip.mp3" />,
    giveUpNotice: "alert: Couldn't load this media.Retry",
  },
  {
    name: 'sidebar video',
    tag: 'video',
    src: '/v1/brains/p1/assets/download?path=docs%2Fclip.mp4',
    element: <AssetPreview assetPath="docs/clip.mp4" mediaKind="video" />,
    giveUpNotice: 'file card clip.mp4: Retry, Open file, Download',
  },
  {
    name: 'sidebar audio',
    tag: 'audio',
    src: '/v1/brains/p1/assets/download?path=docs%2Fclip.mp3',
    element: <AssetPreview assetPath="docs/clip.mp3" mediaKind="audio" />,
    giveUpNotice: 'file card clip.mp3: Retry, Open file, Download',
  },
];

function mount(player: Player, initial: Partial<MediaState> = {}, { loadStart = true } = {}) {
  const { container } = renderWithI18n(player.element);
  const element = container.querySelector(player.tag);
  if (element === null) throw new Error(`${player.name} rendered no <${player.tag}>`);
  const state = fakeMedia(element, initial);
  if (loadStart) fireEvent.loadStart(element);
  return { container, element, state };
}

type Signal = 'error' | 'stalled' | 'seeked';

function signalAfter(element: HTMLMediaElement, signal: Signal, ageMs: number): void {
  vi.setSystemTime(T0 + ageMs);
  fireEvent(element, new Event(signal));
}

function retryOffered(): boolean {
  return screen.queryByRole('button', { name: 'Retry' }) !== null;
}

function giveUpNotice(): string {
  const alert = screen.queryByRole('alert');
  if (alert !== null) return `alert: ${alert.textContent}`;
  const card = screen.getByRole('region');
  const buttons = within(card)
    .getAllByRole('button')
    .map((button) => button.textContent)
    .join(', ');
  return `file card ${card.getAttribute('aria-label')}: ${buttons}`;
}

function outcome(element: HTMLMediaElement, state: MediaState): string {
  if (retryOffered()) return 'give-up';
  if (!element.isConnected) return 'unmounted';
  return state.loads === 0 ? 'ignore' : state.loads === 1 ? 'reload' : `loads:${state.loads}`;
}

const originalLocation = location.href;
const CLOUD_BRAIN_TAB = '/projects/p1/';

beforeEach(() => {
  vi.useFakeTimers({
    now: T0,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  window.history.replaceState(null, '', CLOUD_BRAIN_TAB);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, '', originalLocation);
});

const editorPlayers = [
  {
    name: 'editor video',
    tag: 'video',
    element: (controls: boolean) => <Video src="/docs/clip.mp4" controls={controls} />,
  },
  {
    name: 'editor audio',
    tag: 'audio',
    element: (controls: boolean) => <Audio src="/docs/clip.mp3" controls={controls} />,
  },
] as const;

function retryControlsOff({ tag, element }: (typeof editorPlayers)[number]) {
  const rendered = renderWithI18n(element(false));
  const first = rendered.container.querySelector(tag);
  if (first === null) throw new Error(`no <${tag}> rendered`);
  fakeMedia(first);
  fireEvent.loadStart(first);
  const focusedOnMount = document.activeElement;
  signalAfter(first, 'error', YOUNG);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  const restored = rendered.container.querySelector(tag);
  if (restored === null) throw new Error('Retry rendered no player');
  return { ...rendered, focusedOnMount, restored };
}

test.each(editorPlayers)(
  'Retry lands focus on the restored $name even with its controls off, and a first mount takes none',
  (player) => {
    const { focusedOnMount, restored } = retryControlsOff(player);
    expect(focusedOnMount).toBe(document.body);
    expect(restored.controls).toBe(false);
    expect(document.activeElement).toBe(restored);
  },
);

test.each(editorPlayers)(
  'a retried $name whose controls come back on drops the focus-only tabindex and rejoins the Tab order',
  (player) => {
    const { container, rerender, restored } = retryControlsOff(player);
    expect(restored.getAttribute('tabindex')).toBe('-1');

    rerender(player.element(true));

    expect(container.querySelector(player.tag)).toBe(restored);
    expect(restored.controls).toBe(true);
    expect(restored.hasAttribute('tabindex')).toBe(false);
  },
);

describe.each(players)('$name media recovery', (player) => {
  test.each<[Signal, number, string]>([
    ['error', YOUNG, 'give-up'],
    ['error', OLD, 'reload'],
    ['stalled', YOUNG, 'ignore'],
    ['stalled', OLD, 'reload'],
    ['seeked', YOUNG, 'ignore'],
    ['seeked', OLD, 'reload'],
  ])('%s on a source aged %d ms is %s', (signal, ageMs, expected) => {
    const { element, state } = mount(player, { currentTime: 30, buffered: [[0, 10]] });
    signalAfter(element, signal, ageMs);
    expect(outcome(element, state)).toBe(expected);
  });

  test('a source whose loadstart went unobserved is aged from mount', () => {
    const young = mount(player, {}, { loadStart: false });
    signalAfter(young.element, 'error', YOUNG);
    expect(outcome(young.element, young.state)).toBe('give-up');
  });

  test('a reload of a playing source resumes at the same position', () => {
    const { element, state } = mount(player, { currentTime: 30, paused: false });
    signalAfter(element, 'error', OLD);
    fireEvent.loadedMetadata(element);
    expect({
      src: element.getAttribute('src'),
      currentTime: state.currentTime,
      paused: state.paused,
      loads: state.loads,
    }).toEqual({ src: player.src, currentTime: 30, paused: false, loads: 1 });
  });

  test('a reload of a paused source restores the position and stays paused', () => {
    const { element, state } = mount(player, { currentTime: 12, paused: true });
    signalAfter(element, 'stalled', OLD);
    fireEvent.loadedMetadata(element);
    expect({ currentTime: state.currentTime, paused: state.paused }).toEqual({
      currentTime: 12,
      paused: true,
    });
  });

  test('the restore seek after a reload is not a second failure', () => {
    const { element, state } = mount(player, { currentTime: 30, paused: false });
    signalAfter(element, 'seeked', OLD);
    fireEvent.loadStart(element);
    fireEvent.loadedMetadata(element);
    signalAfter(element, 'seeked', OLD + 900);
    expect(outcome(element, state)).toBe('reload');
  });

  test('giving up tears down the fetch and offers Retry', () => {
    const { element, state } = mount(player);
    element.append(document.createElement('source'));
    signalAfter(element, 'error', YOUNG);
    expect({
      src: element.getAttribute('src'),
      sources: element.querySelectorAll('source').length,
      loads: state.loads,
      mounted: element.isConnected,
      notice: giveUpNotice(),
    }).toEqual({
      src: null,
      sources: 0,
      loads: 1,
      mounted: false,
      notice: player.giveUpNotice,
    });
  });

  test('Retry restores the source with a fresh age', () => {
    const { container, element } = mount(player);
    signalAfter(element, 'error', YOUNG);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const restored = container.querySelector(player.tag);
    if (restored === null) throw new Error('Retry rendered no player');
    const state = fakeMedia(restored);
    expect({ src: restored.getAttribute('src'), retry: retryOffered() }).toEqual({
      src: player.src,
      retry: false,
    });

    fireEvent.loadStart(restored);
    signalAfter(restored, 'error', YOUNG + 5 * 60_000);
    expect(outcome(restored, state)).toBe('give-up');
  });

  test('Retry moves focus to the restored player, and a first mount takes none', () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      const { container, element } = mount(player);
      expect(focus).not.toHaveBeenCalled();
      signalAfter(element, 'error', YOUNG);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      const restored = container.querySelector(player.tag);
      if (restored === null) throw new Error('Retry rendered no player');
      expect(focus.mock.contexts).toEqual([restored]);
      expect(restored.hasAttribute('tabindex')).toBe(false);
    } finally {
      focus.mockRestore();
    }
  });

  test('no timer, seeking event or pending seek loads the source', () => {
    const { element, state } = mount(player, { currentTime: 30 });
    vi.advanceTimersByTime(3 * 60 * 60_000);
    fireEvent.seeking(element);
    const afterTimersAndSeeking = state.loads;
    state.seeking = true;
    state.readyState = 2;
    fireEvent(element, new Event('stalled'));
    const duringPendingSeek = state.loads;
    state.seeking = false;
    fireEvent(element, new Event('error'));
    expect({ afterTimersAndSeeking, duringPendingSeek, afterError: state.loads }).toEqual({
      afterTimersAndSeeking: 0,
      duringPendingSeek: 0,
      afterError: 1,
    });
  });
});

describe('sources that cannot hold an expiring link', () => {
  const noExpiry = [
    { name: 'a local project video', tab: '/', element: <Video src="/docs/missing.mp4" /> },
    { name: 'a local project audio', tab: '/', element: <Audio src="/docs/missing.mp3" /> },
    {
      name: 'a local sidebar video',
      tab: '/',
      element: <AssetPreview assetPath="docs/missing.mp4" mediaKind="video" />,
    },
    {
      name: 'an external video on a cloud project',
      tab: CLOUD_BRAIN_TAB,
      element: <Video src="https://media.example.com/clip.mp4" preload="none" />,
    },
  ];

  test.each(noExpiry)(
    '$name keeps its player and never reloads on any failure signal',
    ({ tab, element }) => {
      window.history.replaceState(null, '', tab);
      const { container } = renderWithI18n(element);
      const media = container.querySelector('video, audio');
      if (!(media instanceof HTMLMediaElement)) throw new Error('no media element rendered');
      const src = media.getAttribute('src');
      const state = fakeMedia(media, { currentTime: 30, buffered: [[0, 10]] });
      fireEvent.loadStart(media);
      for (const [signal, ageMs] of [
        ['error', YOUNG],
        ['stalled', OLD],
        ['seeked', OLD],
        ['error', OLD],
      ] as const) {
        signalAfter(media, signal, ageMs);
      }
      expect({
        mounted: media.isConnected,
        src: media.getAttribute('src'),
        loads: state.loads,
        retry: retryOffered(),
      }).toEqual({ mounted: true, src, loads: 0, retry: false });
    },
  );
});
