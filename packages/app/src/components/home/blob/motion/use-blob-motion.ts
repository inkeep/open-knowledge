import { type RefObject, useEffect, useRef } from 'react';
import { MASCOT_OUTLINE_PATH } from '@/components/mascot-outline';
import type { Say } from '../speech/use-blob-speech';
import type { HomeBlob } from '../use-home-blob';
import { BlobBody, type Bounds, type Perch } from './blob-body';
import { BACKDROP_PATH, deformedSkin } from './blob-skin';
import {
  boundsWithin,
  clientRectOf,
  elementOf,
  middleOf,
  perchFromRect,
  readPerches,
  scrollerOf,
} from './perches';

export interface DragState {
  pointerId: number;
  x: number;
  y: number;
  from: { x: number; y: number };
  samples: { x: number; y: number; t: number }[];
  moving: boolean;
}

export interface BlobRig {
  readonly body: BlobBody;
  drag: DragState | null;
  swallowClick: boolean;
}

const REST_MS = 2600;
const REST_JITTER_MS = 1800;
const LEAN_DEG = 12;

function pickNext(count: number, current: number): number {
  if (count <= 1) return 0;
  return (Math.max(current, 0) + 1 + Math.floor(Math.random() * (count - 1))) % count;
}

export function useBlobMotion({
  blob,
  size,
  enabled,
  hovered,
  say,
}: {
  blob: HomeBlob;
  size: number;
  enabled: boolean;
  hovered: RefObject<Element | null>;
  say: Say;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const figure = useRef<HTMLDivElement>(null);
  const outline = useRef<SVGPathElement>(null);
  const backdrop = useRef<SVGPathElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const rig = useRef<BlobRig | null>(null);
  const latest = useRef(blob);
  const half = size / 2;

  useEffect(() => {
    latest.current = blob;
  });

  useEffect(() => {
    const stageElement = stage.current;
    if (!enabled || stageElement === null) return;
    const origin = stageElement.getBoundingClientRect();
    const scroller = scrollerOf(stageElement);
    const released = latest.current.releasedFrom;
    const first = readPerches(stageElement, origin, half).perches[0];
    const body = released
      ? new BlobBody(released.left + released.width / 2 - origin.left, released.bottom - origin.top)
      : new BlobBody(first ? middleOf(first) : 0, first?.top ?? 0);
    const state: BlobRig = { body, drag: null, swallowClick: false };
    rig.current = state;
    const grab = latest.current.takeGrab();
    if (grab !== null && shell.current !== null) {
      state.drag = { ...grab, from: grab, samples: [grab], moving: false };
      try {
        shell.current.setPointerCapture(grab.pointerId);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        state.drag = null;
      }
    }
    const seen = new Set<string>();
    let sittingOn: Element | null = null;
    let perchIndex = -1;
    let nextHopAt = 0;
    let home: Perch | null = null;
    let hops = 0;
    let last: number | null = null;
    let frame = 0;

    const choose = (now: number, perches: readonly Perch[], hoveredIndex: number) => {
      const current = latest.current;
      if (current.homing && home === null) {
        const spot = current.spot.current;
        if (spot === null) return current.arrivedHome();
        const target = perchFromRect(
          spot.getBoundingClientRect(),
          stageElement.getBoundingClientRect(),
        );
        if (body.hopTo(target, middleOf(target))) {
          home = target;
          say('home');
        }
        return;
      }
      if (body.phase !== 'sit' || home !== null || current.held) return;
      const index =
        hoveredIndex >= 0
          ? hoveredIndex === perchIndex
            ? -1
            : hoveredIndex
          : now >= nextHopAt
            ? pickNext(perches.length, perchIndex)
            : -1;
      const perch = perches[index];
      if (perch === undefined) return;
      const x =
        index === perchIndex
          ? perch.left + Math.random() * (perch.right - perch.left)
          : middleOf(perch);
      if (body.hopTo(perch, x) && ++hops > 1) say('hop', null, 0.35);
    };

    let deformed = false;
    const restoreSkin = () => {
      if (!deformed) return;
      outline.current?.setAttribute('d', MASCOT_OUTLINE_PATH);
      backdrop.current?.setAttribute('d', BACKDROP_PATH);
      deformed = false;
    };

    const paint = (bounds: Bounds) => {
      const height = 1 + body.squash;
      if (shell.current !== null) {
        const angle = (body.tilt * Math.PI) / 180;
        const shift = half * height * Math.sin(angle);
        const width = half * Math.hypot(Math.cos(angle) / height, Math.sin(angle) * height);
        const left = bounds.left + Math.max(0, width - half - shift);
        const right = bounds.right - Math.max(0, width - half + shift);
        const x = body.heading || body.perch ? body.x : Math.max(left, Math.min(right, body.x));
        shell.current.style.transform = `translate(${x - half}px, ${body.y - size}px)`;
      }
      if (figure.current !== null)
        figure.current.style.transform = `rotate(${body.tilt}deg) scale(${1 / height}, ${height})`;
      const skin = deformedSkin(body);
      if (skin === null) restoreSkin();
      else {
        outline.current?.setAttribute('d', skin.outline);
        backdrop.current?.setAttribute('d', skin.backdrop);
        deformed = true;
      }
      const bubbleElement = bubble.current;
      if (bubbleElement === null) return;
      const width = bubbleElement.offsetWidth;
      const left = Math.min(
        Math.max(body.x - width / 2, bounds.left - half),
        bounds.right + half - width,
      );
      const above = body.y - size * (1 + Math.max(body.squash, 0)) - bubbleElement.offsetHeight - 8;
      const top = above < bounds.top - size ? body.y + 8 : above;
      bubbleElement.style.transform = `translate(${left}px, ${top}px)`;
    };

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      const dt = last === null ? 0 : Math.min((now - last) / 1000, 1 / 30);
      last = now;
      const here = stageElement.getBoundingClientRect();
      const { perches, elements } = readPerches(stageElement, here, half);
      const bounds = boundsWithin(
        scroller === null ? null : clientRectOf(scroller),
        here,
        half,
        size,
      );
      const drag = state.drag;
      if (
        drag !== null &&
        !drag.moving &&
        shell.current?.hasPointerCapture(drag.pointerId) === true
      )
        return paint(bounds);
      const hoveredIndex = hovered.current === null ? -1 : elements.indexOf(hovered.current);
      perchIndex = sittingOn === null ? -1 : elements.indexOf(sittingOn);
      const sitting = perches[perchIndex];
      if (sitting !== undefined && body.phase === 'sit') {
        body.y = sitting.top;
        body.x = Math.min(Math.max(body.x, sitting.left), sitting.right);
      }
      if (drag?.moving)
        body.dragTo(
          Math.min(Math.max(drag.x - here.left, bounds.left), bounds.right),
          Math.min(Math.max(drag.y - here.top + half, bounds.top), bounds.floor),
          dt,
        );
      else choose(now, perches, hoveredIndex);

      const leaning = body.phase === 'sit' && perchIndex >= 0 && perchIndex === hoveredIndex;
      const event = body.step(dt, perches, bounds, leaning ? LEAN_DEG : 0);
      if (event?.kind === 'landed') {
        if (home !== null && event.perch === home) {
          cancelAnimationFrame(frame);
          latest.current.arrivedHome();
          return;
        }
        home = null;
        sittingOn = event.perch === null ? null : elementOf(event.perch);
        nextHopAt = now + REST_MS + Math.random() * REST_JITTER_MS;
        const name = event.perch?.name ?? null;
        if (name !== null && sittingOn === hovered.current) {
          say('peek', name, seen.has(name) ? 0.15 : 0.9);
          seen.add(name);
        }
      } else if (event?.kind === 'bounced' && event.impact > 1600) {
        say('dizzy');
      }
      paint(bounds);
    };
    frame = requestAnimationFrame(tick);
    const painted = [shell.current, figure.current, bubble.current];
    return () => {
      cancelAnimationFrame(frame);
      rig.current = null;
      restoreSkin();
      for (const element of painted) if (element !== null) element.style.transform = '';
    };
  }, [enabled, half, size, hovered, say]);

  return { stage, shell, figure, outline, backdrop, bubble, rig };
}
