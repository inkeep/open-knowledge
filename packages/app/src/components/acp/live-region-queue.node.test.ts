import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CLEAR_TO_WRITE_MS, createLiveRegionQueue } from './live-region-queue';

const SPACING_MS = 150;
const FRAME_MS = 16;
const WRITE_MS = CLEAR_TO_WRITE_MS + 2 * FRAME_MS;
const NEXT_MESSAGE_MS = SPACING_MS + WRITE_MS;

function recordingRegion() {
  const writes: string[] = [];
  let text = '';
  const region = {
    get textContent(): string {
      return text;
    },
    set textContent(value: string | null) {
      text = value ?? '';
      writes.push(text);
    },
  };
  return { region, writes, spoken: () => writes.filter((write) => write !== '') };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('requestAnimationFrame', (step: FrameRequestCallback) =>
    setTimeout(() => step(0), FRAME_MS),
  );
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('live region queue', () => {
  test('writes a message only after the emptied region has stayed empty for two frames', () => {
    const { region } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning']);
    vi.advanceTimersByTime(CLEAR_TO_WRITE_MS + FRAME_MS);
    expect(region.textContent).toBe('');

    vi.advanceTimersByTime(FRAME_MS);
    expect(region.textContent).toBe('first warning');
    queue.dispose();
  });

  test('spaces a burst so a later message cannot overwrite an unheard one', () => {
    const { region } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning', 'second warning', 'third warning']);

    vi.advanceTimersByTime(WRITE_MS);
    expect(region.textContent).toBe('first warning');
    vi.advanceTimersByTime(NEXT_MESSAGE_MS);
    expect(region.textContent).toBe('second warning');
    vi.advanceTimersByTime(NEXT_MESSAGE_MS);
    expect(region.textContent).toBe('third warning');
    queue.dispose();
  });

  test('empties the region before repeating an identical message', () => {
    const { region, writes } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['the agent reported a warning', 'the agent reported a warning']);
    vi.advanceTimersByTime(WRITE_MS);
    expect(region.textContent).toBe('the agent reported a warning');

    vi.advanceTimersByTime(SPACING_MS);
    expect(region.textContent).toBe('');

    vi.advanceTimersByTime(WRITE_MS);
    expect(writes).toEqual([
      '',
      'the agent reported a warning',
      '',
      'the agent reported a warning',
    ]);
    queue.dispose();
  });

  test('holds the spacing across separate arrivals, not just within one burst', () => {
    const { region } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning']);
    vi.advanceTimersByTime(WRITE_MS);
    queue.announce(['second warning']);

    vi.advanceTimersByTime(SPACING_MS / 2);
    expect(region.textContent).toBe('first warning');
    vi.advanceTimersByTime(SPACING_MS / 2 + WRITE_MS);
    expect(region.textContent).toBe('second warning');
    queue.dispose();
  });

  test('a message that arrives while the first waits for its frames keeps the full spacing', () => {
    const { region } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning']);
    vi.advanceTimersByTime(CLEAR_TO_WRITE_MS + FRAME_MS);
    queue.announce(['second warning']);
    vi.advanceTimersByTime(FRAME_MS);
    expect(region.textContent).toBe('first warning');

    vi.advanceTimersByTime(SPACING_MS - 1);
    expect(region.textContent).toBe('first warning');
    vi.advanceTimersByTime(1 + WRITE_MS);
    expect(region.textContent).toBe('second warning');
    queue.dispose();
  });

  test('announces nothing for an empty batch', () => {
    const { region, writes } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce([]);
    vi.advanceTimersByTime(NEXT_MESSAGE_MS * 4);

    expect(writes).toEqual([]);
    queue.dispose();
  });

  test('drops queued messages once disposed', () => {
    const { region, spoken } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning', 'second warning']);
    vi.advanceTimersByTime(WRITE_MS);
    queue.dispose();
    vi.advanceTimersByTime(NEXT_MESSAGE_MS * 4);

    expect(spoken()).toEqual(['first warning']);
  });

  test('writes nothing when disposed while waiting for frames', () => {
    const { region, spoken } = recordingRegion();
    const queue = createLiveRegionQueue({ region: () => region, spacingMs: SPACING_MS });

    queue.announce(['first warning']);
    vi.advanceTimersByTime(CLEAR_TO_WRITE_MS + FRAME_MS);
    queue.dispose();
    vi.advanceTimersByTime(NEXT_MESSAGE_MS * 4);

    expect(spoken()).toEqual([]);
  });
});
