import type { Collaborator, SocketId } from '@excalidraw/excalidraw/types';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Awareness } from 'y-protocols/awareness';
import { subscribeBoardCollaborators, watchBoard } from '@/lib/excalidraw-presence.ts';

export interface SnapshotFrame {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
}

type Affine = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

interface ImageBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly transform: Affine;
  readonly originX: number;
  readonly originY: number;
}

function affineOf(transform: string): Affine {
  const values = /^matrix\((.+)\)$/.exec(transform)?.[1]?.split(',').map(Number);
  if (values?.length !== 6 || !values.every(Number.isFinite)) return IDENTITY;
  const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = values;
  return [a, b, c, d, e, f];
}

function imageBox(image: HTMLImageElement): ImageBox {
  const style = getComputedStyle(image);
  const [originX = 0, originY = 0] = style.transformOrigin.split(' ').map(Number.parseFloat);
  return {
    left: image.offsetLeft,
    top: image.offsetTop,
    width: image.offsetWidth,
    height: image.offsetHeight,
    transform: affineOf(style.transform),
    originX,
    originY,
  };
}

function placeOnImage(box: ImageBox, x: number, y: number): { left: number; top: number } {
  const [a, b, c, d, e, f] = box.transform;
  const fromOriginX = x * box.width - box.originX;
  const fromOriginY = y * box.height - box.originY;
  return {
    left: box.left + box.originX + a * fromOriginX + c * fromOriginY + e,
    top: box.top + box.originY + b * fromOriginX + d * fromOriginY + f,
  };
}

function hashToInteger(id: string): number {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash << 5) - hash + id.charCodeAt(index);
  }
  return hash;
}

// UPSTREAM(@excalidraw/excalidraw@0.18.0-abeeaeb): getClientColor is not exported; this mirrors its hue so an embed cursor matches the board editor's
function cursorColor(socketId: SocketId, collaborator: Collaborator): string {
  const hue = (Math.abs(hashToInteger(collaborator.id || socketId)) % 37) * 10;
  return `hsl(${hue}, 100%, 83%)`;
}

export function BoardCursorOverlay({
  image,
  awareness,
  frame,
}: {
  image: HTMLImageElement | null;
  awareness: Awareness | null;
  frame: SnapshotFrame;
}) {
  const [box, setBox] = useState<ImageBox | null>(null);
  const [collaborators, setCollaborators] = useState<Map<SocketId, Collaborator>>(() => new Map());

  useEffect(() => {
    if (image === null) {
      setBox(null);
      return;
    }
    let nextFrame = 0;
    const follow = () => {
      flushSync(() => setBox(imageBox(image)));
      nextFrame = image.getAnimations().length > 0 ? requestAnimationFrame(follow) : 0;
    };
    const measureNextFrame = () => {
      cancelAnimationFrame(nextFrame);
      nextFrame = requestAnimationFrame(follow);
    };
    const measureNow = () => {
      cancelAnimationFrame(nextFrame);
      follow();
    };
    setBox(imageBox(image));
    const observer = new ResizeObserver(measureNextFrame);
    observer.observe(image);
    if (image.offsetParent !== null) observer.observe(image.offsetParent);
    image.addEventListener('load', measureNextFrame);
    image.addEventListener('panzoomchange', measureNow);
    return () => {
      cancelAnimationFrame(nextFrame);
      observer.disconnect();
      image.removeEventListener('load', measureNextFrame);
      image.removeEventListener('panzoomchange', measureNow);
    };
  }, [image]);

  useEffect(() => {
    if (awareness === null) {
      setCollaborators(new Map());
      return;
    }
    const stopWatching = watchBoard(awareness);
    const unsubscribe = subscribeBoardCollaborators(awareness, setCollaborators);
    return () => {
      unsubscribe();
      stopWatching();
    };
  }, [awareness]);

  if (box === null) return null;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute top-0 left-0">
      {[...collaborators].map(([socketId, collaborator]) => {
        const pointer = collaborator.pointer;
        if (pointer === undefined) return null;
        const x = (pointer.x - frame.originX) / frame.width;
        const y = (pointer.y - frame.originY) / frame.height;
        if (x < 0 || x > 1 || y < 0 || y > 1) return null;
        const color = cursorColor(socketId, collaborator);
        const tip = placeOnImage(box, x, y);
        return (
          <div
            key={socketId}
            className="absolute"
            data-board-cursor={collaborator.username ?? ''}
            style={tip}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="15"
              viewBox="0 0 12 15"
              className="block overflow-visible"
            >
              <path
                d="M0 0 L0 14 L4 9 L11 8 Z"
                className="text-foreground"
                fill={color}
                stroke="currentColor"
                strokeWidth="1"
              />
            </svg>
            {collaborator.username ? (
              <span
                className="absolute top-4 left-1.5 whitespace-nowrap rounded-lg px-1.5 py-0.5 text-xs font-semibold text-black"
                style={{ backgroundColor: color }}
              >
                {collaborator.username}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
