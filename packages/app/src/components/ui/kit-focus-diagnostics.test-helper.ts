import type { TestContext } from 'vitest';
import { cdp } from 'vitest/browser';

function elementIdentity(element: Element | null) {
  if (element === null) return null;
  const path: number[] = [];
  let current = element;
  while (current.parentElement !== null) {
    path.unshift([...current.parentElement.children].indexOf(current));
    current = current.parentElement;
  }
  return {
    tag: element.tagName,
    id: element.id,
    path,
    role: element.getAttribute('role'),
    slot: element.getAttribute('data-slot'),
    label: element.getAttribute('aria-label'),
    testId: element.getAttribute('data-testid'),
    text: element.childElementCount === 0 ? element.textContent : null,
    highlighted: element.getAttribute('data-highlighted'),
    activeDescendant: element.getAttribute('aria-activedescendant'),
  };
}

function rectangle(rect: DOMRectReadOnly) {
  const { x, y, width, height, top, right, bottom, left } = rect;
  return { x, y, width, height, top, right, bottom, left };
}

export function captureBoundaryState(
  subject: { target: HTMLElement; surface: HTMLElement },
  frame: Element,
) {
  const started = performance.now();
  try {
    const ancestors: Element[] = [];
    let ancestor: Element | null = subject.target;
    while (ancestor !== null) {
      ancestors.push(ancestor);
      ancestor = ancestor.parentElement;
    }
    return {
      at: performance.now(),
      forcedColors: matchMedia('(forced-colors: active)').matches,
      target: rectangle(subject.target.getBoundingClientRect()),
      surface: rectangle(subject.surface.getBoundingClientRect()),
      frame: rectangle(frame.getBoundingClientRect()),
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      parentViewport: {
        width: window.parent.innerWidth,
        height: window.parent.innerHeight,
        scrollX: window.parent.scrollX,
        scrollY: window.parent.scrollY,
      },
      scrollOffsets: ancestors.map((element) => ({
        element: elementIdentity(element),
        left: element.scrollLeft,
        top: element.scrollTop,
      })),
      paintAncestors: ancestors.map((element) => {
        const style = getComputedStyle(element);
        return {
          element: elementIdentity(element),
          rect: rectangle(element.getBoundingClientRect()),
          focused: document.activeElement === element,
          focusVisible: element.matches(':focus-visible'),
          highlighted: element.getAttribute('data-highlighted'),
          paint: Object.fromEntries(
            [
              'background-color',
              'background-image',
              'background-clip',
              'outline',
              'outline-offset',
              'box-shadow',
              'border-radius',
              'opacity',
              'transform',
              'translate',
              'scale',
              'will-change',
              'filter',
              'backdrop-filter',
              'clip-path',
              'overflow',
              'contain',
              'isolation',
              'transition',
              'transition-property',
              'transition-duration',
              'transition-delay',
              'transition-timing-function',
              'animation',
              'animation-name',
              'animation-duration',
              'animation-delay',
              'animation-timing-function',
              'animation-iteration-count',
              'animation-fill-mode',
              'animation-play-state',
            ].map((name) => [name, style.getPropertyValue(name)]),
          ),
        };
      }),
      focused: elementIdentity(document.activeElement),
      highlighted: [...document.querySelectorAll('[data-highlighted]')].map(elementIdentity),
      animations: document.getAnimations().map((animation) => {
        const effect = animation.effect;
        const timing = effect === null ? null : effect.getComputedTiming();
        return {
          id: animation.id,
          type: animation.constructor.name,
          name: animation instanceof CSSAnimation ? animation.animationName : null,
          transition: animation instanceof CSSTransition ? animation.transitionProperty : null,
          playState: animation.playState,
          pending: animation.pending,
          currentTime: String(animation.currentTime),
          startTime: String(animation.startTime),
          playbackRate: animation.playbackRate,
          target: effect instanceof KeyframeEffect ? elementIdentity(effect.target) : null,
          properties:
            effect instanceof KeyframeEffect
              ? [
                  ...new Set(
                    effect
                      .getKeyframes()
                      .flatMap((keyframe) =>
                        Object.keys(keyframe).filter(
                          (key) =>
                            !['offset', 'computedOffset', 'easing', 'composite'].includes(key),
                        ),
                      ),
                  ),
                ]
              : [],
          timing:
            timing === null
              ? null
              : {
                  duration: String(timing.duration),
                  activeDuration: String(timing.activeDuration),
                  endTime: String(timing.endTime),
                  progress: timing.progress,
                  currentIteration: String(timing.currentIteration),
                },
        };
      }),
      collectionDurationMs: performance.now() - started,
    };
  } catch (error) {
    return { unavailable: String(error) };
  }
}

export type CaptureEvidence = {
  phase: string;
  pngBase64: string;
  clip: { x: number; y: number; width: number; height: number; scale: number };
  captureBeyondViewport: boolean;
  before: ReturnType<typeof captureBoundaryState>;
  after: ReturnType<typeof captureBoundaryState>;
};

function pixelDifference(before: ImageData, after: ImageData) {
  const beforeBytes = new DataView(
    before.data.buffer,
    before.data.byteOffset,
    before.data.byteLength,
  );
  const afterBytes = new DataView(after.data.buffer, after.data.byteOffset, after.data.byteLength);
  let differingPixels = 0;
  let maxChannelDifference = 0;
  let left = after.width;
  let top = after.height;
  let right = -1;
  let bottom = -1;
  for (let pixel = 0; pixel < after.width * after.height; pixel++) {
    let difference = 0;
    for (let channel = 0; channel < 4; channel++) {
      const offset = pixel * 4 + channel;
      difference = Math.max(
        difference,
        Math.abs(afterBytes.getUint8(offset) - beforeBytes.getUint8(offset)),
      );
    }
    if (difference === 0) continue;
    differingPixels++;
    maxChannelDifference = Math.max(maxChannelDifference, difference);
    const x = pixel % after.width;
    const y = Math.floor(pixel / after.width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return {
    differingPixels,
    bounds:
      differingPixels === 0
        ? null
        : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
    maxChannelDifference,
  };
}

type RestorationEvidence = {
  version: 1;
  captures: CaptureEvidence[];
  followUps?: FollowUpEvidence;
  followUpError?: string;
} & (
  | { status: 'captured'; difference: ReturnType<typeof pixelDifference> }
  | { status: 'unavailable'; unavailable: string }
);

type FollowUpSample = {
  phase: string;
  difference: ReturnType<typeof pixelDifference>;
  capture: CaptureEvidence;
};

type FollowUpEvidence = {
  samples: FollowUpSample[];
  layers: { at: number; kind: string; payload: unknown }[];
  animationsAtWait: ReturnType<typeof captureBoundaryState>;
  animationOutcomes: ({ status: 'fulfilled' } | { status: 'rejected'; reason: string })[];
  budgetMs: number;
} & ({ status: 'captured' } | { status: 'unavailable'; unavailable: string });

declare module 'vitest' {
  interface TaskMeta {
    kitFocusRestoration?: RestorationEvidence;
  }
}

export function recordRestorationMismatch(
  context: TestContext,
  before: ImageData,
  after: ImageData,
  captures: CaptureEvidence[],
): RestorationEvidence {
  try {
    const difference = pixelDifference(before, after);
    context.task.meta.kitFocusRestoration = {
      version: 1,
      status: 'captured',
      difference,
      captures,
    };
    console.error(
      '[kit-focus] restoration mismatch',
      JSON.stringify({
        test: context.task.name,
        difference,
        evidence: 'assertionResults[].meta.kitFocusRestoration in test-results/vitest-*.json',
      }),
    );
  } catch (error) {
    context.task.meta.kitFocusRestoration = {
      version: 1,
      status: 'unavailable',
      unavailable: String(error),
      captures,
    };
  }
  return context.task.meta.kitFocusRestoration;
}

async function captureFollowUp(
  subject: { target: HTMLElement; surface: HTMLElement },
  frame: Element,
  region: CaptureEvidence,
  phase: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const before = captureBoundaryState(subject, frame);
  const { data: pngBase64 } = await cdp().send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: region.captureBeyondViewport,
    clip: region.clip,
  });
  signal.throwIfAborted();
  const after = captureBoundaryState(subject, frame);
  const bytes = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    signal.throwIfAborted();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('The diagnostic screenshot could not be decoded');
    context.drawImage(image, 0, 0);
    return {
      pixels: context.getImageData(0, 0, canvas.width, canvas.height),
      capture: {
        phase,
        pngBase64,
        clip: region.clip,
        captureBeyondViewport: region.captureBeyondViewport,
        before,
        after,
      },
    };
  } finally {
    image.close();
  }
}

export async function recordRestorationFollowUps(
  context: TestContext,
  evidence: RestorationEvidence,
  before: ImageData,
  subject: { target: HTMLElement; surface: HTMLElement },
  deadline: number,
) {
  if (context.signal.aborted) {
    evidence.followUpError = `Diagnostic collection skipped after task abort: ${String(context.signal.reason)}`;
    return;
  }
  const started = performance.now();
  const budgetMs = Math.max(0, (deadline - started) / 2);
  const samples: FollowUpSample[] = [];
  const layers: FollowUpEvidence['layers'] = [];
  let animationOutcomes: FollowUpEvidence['animationOutcomes'] = [];
  const frame = window.frameElement;
  if (frame === null) {
    evidence.followUpError = 'The browser test iframe was not found for follow-up capture';
    return;
  }
  let animationsAtWait = captureBoundaryState(subject, frame);
  const publish = (
    result: { status: 'captured' } | { status: 'unavailable'; unavailable: string },
  ) => {
    evidence.followUps = {
      ...result,
      samples: [...samples],
      layers: [...layers],
      animationsAtWait,
      animationOutcomes,
      budgetMs,
    };
  };
  const controller = new AbortController();
  const abort = () => controller.abort(context.signal.reason);
  context.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('Diagnostic budget expired')),
    budgetMs,
  );
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
      once: true,
    });
  });
  const step = async <T>(operation: () => Promise<T>) => {
    controller.signal.throwIfAborted();
    return Promise.race([operation(), aborted]);
  };
  const nextFrame = () =>
    new Promise<void>((resolve) => {
      const id = requestAnimationFrame(() => {
        controller.signal.removeEventListener('abort', cancel);
        resolve();
      });
      const cancel = () => cancelAnimationFrame(id);
      controller.signal.addEventListener('abort', cancel, { once: true });
    });
  const session = cdp();
  const tree = (payload: unknown) => layers.push({ at: performance.now(), kind: 'tree', payload });
  const paint = (payload: unknown) =>
    layers.push({ at: performance.now(), kind: 'paint', payload });
  let observingLayers = false;
  let pending = 'diagnostic initialization';
  publish({ status: 'unavailable', unavailable: 'Diagnostic collection pending' });
  try {
    if (budgetMs === 0) throw new Error('No remaining diagnostic budget');
    const region = evidence.captures.at(-1);
    if (region === undefined) throw new Error('The original AFTER capture was not recorded');
    for (const phase of [
      'animation frame 1',
      'animation frame 2',
      'animations finished',
      'layer observation',
    ]) {
      pending = phase;
      publish({ status: 'unavailable', unavailable: `Collecting ${phase}` });
      if (phase === 'layer observation') {
        session.on('LayerTree.layerTreeDidChange', tree);
        session.on('LayerTree.layerPainted', paint);
        observingLayers = true;
        await step(() => session.send('LayerTree.enable'));
      } else if (phase === 'animations finished') {
        animationsAtWait = captureBoundaryState(subject, frame);
        const running = document
          .getAnimations()
          .filter((animation) => animation.playState === 'running' || animation.pending);
        const outcomes = await step(() =>
          Promise.allSettled(running.map((animation) => animation.finished)),
        );
        animationOutcomes = outcomes.map((outcome) =>
          outcome.status === 'fulfilled'
            ? { status: outcome.status }
            : { status: outcome.status, reason: String(outcome.reason) },
        );
      } else {
        await step(nextFrame);
      }
      const observation = await step(() =>
        captureFollowUp(subject, frame, region, phase, controller.signal),
      );
      controller.signal.throwIfAborted();
      samples.push({
        phase,
        difference: pixelDifference(before, observation.pixels),
        capture: observation.capture,
      });
    }
    publish({ status: 'captured' });
  } catch (error) {
    publish({ status: 'unavailable', unavailable: `${pending}: ${String(error)}` });
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener('abort', abort);
    session.off('LayerTree.layerTreeDidChange', tree);
    session.off('LayerTree.layerPainted', paint);
    if (observingLayers) {
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          evidence.followUpError = 'No remaining LayerTree cleanup budget';
        } else {
          await Promise.race([
            session.send('LayerTree.disable'),
            new Promise<never>((_resolve, reject) => {
              cleanupTimer = setTimeout(
                () => reject(new Error('LayerTree cleanup budget expired')),
                remaining / 2,
              );
            }),
          ]);
        }
      } catch (error) {
        evidence.followUpError = `LayerTree cleanup: ${String(error)}`;
      } finally {
        clearTimeout(cleanupTimer);
      }
    }
  }
}
