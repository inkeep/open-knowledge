import type { PointerEvent, RefObject, SyntheticEvent } from 'react';
import type { BlobRig } from '../motion/use-blob-motion';

const DRAG_START_PX = 4;
const SAMPLES_KEPT = 16;
const LOUD_THROW = 900;
const THROW_WINDOW_MS = 100;

export function useBlobDrag(
  rig: RefObject<BlobRig | null>,
  { onGrab, onThrow }: { onGrab: () => void; onThrow: (fast: boolean) => void },
) {
  const owned = (event: PointerEvent<HTMLElement>) => {
    const state = rig.current;
    const drag = state?.drag;
    if (state == null || drag == null || drag.pointerId !== event.pointerId) return null;
    return { state, drag };
  };
  const letGo = (event: PointerEvent<HTMLElement>) => {
    const held = owned(event);
    if (held === null) return;
    held.state.drag = null;
    if (held.drag.moving) held.state.body.throw(0, 0);
  };
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      const state = rig.current;
      if (state === null || event.button !== 0) return;
      if (state.drag !== null && state.drag.pointerId !== event.pointerId) return;
      const sample = { x: event.clientX, y: event.clientY, t: event.timeStamp };
      state.drag = {
        pointerId: event.pointerId,
        ...sample,
        from: sample,
        samples: [sample],
        moving: false,
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const held = owned(event);
      if (held === null) return;
      const { state, drag } = held;
      if (!drag.moving && (event.buttons & 1) === 0) {
        state.drag = null;
        return;
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.samples = [...drag.samples, { x: drag.x, y: drag.y, t: event.timeStamp }].slice(
        -SAMPLES_KEPT,
      );
      if (drag.moving) return;
      if (Math.hypot(drag.x - drag.from.x, drag.y - drag.from.y) < DRAG_START_PX) return;
      drag.moving = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      state.body.grab();
      onGrab();
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      const held = owned(event);
      if (held === null) return;
      const { state, drag } = held;
      state.drag = null;
      if (!drag.moving) return;
      state.swallowClick = true;
      const end = { x: event.clientX, y: event.clientY, t: event.timeStamp };
      const first = drag.samples.find((sample) => end.t - sample.t <= THROW_WINDOW_MS);
      if (first === undefined) return state.body.throw(0, 0);
      const seconds = Math.max((end.t - first.t) / 1000, 0.016);
      const vx = (end.x - first.x) / seconds;
      const vy = (end.y - first.y) / seconds;
      state.body.throw(vx, vy);
      onThrow(Math.hypot(vx, vy) > LOUD_THROW);
    },
    onPointerCancel: letGo,
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => {
      if (event.target === event.currentTarget) letGo(event);
    },
    onClickCapture: (event: SyntheticEvent) => {
      if (rig.current?.swallowClick !== true) return;
      rig.current.swallowClick = false;
      event.stopPropagation();
    },
  };
}
