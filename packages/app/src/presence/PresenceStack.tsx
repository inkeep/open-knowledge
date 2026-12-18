import { Component, createRef, type ReactNode } from 'react';
import { prefersReducedMotion } from '@/hooks/use-reduced-motion';
import { cn } from '@/lib/utils';

export const PRESENCE_ENTER_MS = 320;
export const PRESENCE_EXIT_MS = 240;
export const PRESENCE_MOVE_MS = 360;
const PRESENCE_FROM_SCALE = '0.6';
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const SETTLED_PX = 0.5;
const KEYED_CHILD = ':scope > [data-presence-key]';
const GHOST_STRIPPED_ATTRIBUTE = /^(aria-|data-presence-key$)/;

type Placement = {
  el: HTMLElement;
  x: number;
  y: number;
  width: number;
  height: number;
  home: { x: number; y: number };
  opacity: string;
  scale: string;
};
type Placements = Map<string, Placement>;
type Snapshot = { placements: Placements; origin: DOMRect };

const supportsAnimation =
  typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';

function centerOf(el: HTMLElement): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function homeOf(el: HTMLElement): { x: number; y: number } {
  const parent = el.offsetParent?.getBoundingClientRect();
  return { x: (parent?.left ?? 0) + el.offsetLeft, y: (parent?.top ?? 0) + el.offsetTop };
}

function keyedChildren(stack: HTMLElement): [string, HTMLElement][] {
  return Array.from(stack.querySelectorAll<HTMLElement>(KEYED_CHILD), (el) => [
    el.dataset.presenceKey ?? '',
    el,
  ]);
}

function measure(stack: HTMLElement): Placements {
  return new Map(
    keyedChildren(stack).map(([key, el]) => {
      const style = getComputedStyle(el);
      return [
        key,
        {
          el,
          ...centerOf(el),
          width: el.offsetWidth,
          height: el.offsetHeight,
          home: homeOf(el),
          opacity: style.opacity,
          scale: style.scale === 'none' ? '1' : style.scale,
        },
      ];
    }),
  );
}

function ghostOf(placement: Placement, origin: DOMRect): HTMLElement {
  const ghost = placement.el.cloneNode(true) as HTMLElement;
  for (const node of [ghost, ...ghost.querySelectorAll('*')]) {
    for (const { name } of Array.from(node.attributes)) {
      const strip =
        GHOST_STRIPPED_ATTRIBUTE.test(name) || (name === 'id' && !(node instanceof SVGElement));
      if (strip) node.removeAttribute(name);
    }
  }
  Object.assign(ghost.style, {
    position: 'absolute',
    left: `${placement.x - origin.left - placement.width / 2}px`,
    top: `${placement.y - origin.top - placement.height / 2}px`,
    margin: '0',
    translate: 'none',
    transition: 'none',
  });
  return ghost;
}

function holdGhosts(ghostLayer: HTMLElement, before: DOMRect, after: DOMRect) {
  const dx = after.left - before.left;
  const dy = after.top - before.top;
  if (Math.abs(dx) < SETTLED_PX && Math.abs(dy) < SETTLED_PX) return;
  for (const ghost of Array.from(ghostLayer.children) as HTMLElement[]) {
    ghost.style.left = `${Number.parseFloat(ghost.style.left) - dx}px`;
    ghost.style.top = `${Number.parseFloat(ghost.style.top) - dy}px`;
  }
}

export class PresenceStack extends Component<{ empty: boolean; children: ReactNode }> {
  private readonly rootRef = createRef<HTMLDivElement>();
  private readonly ghostLayerRef = createRef<HTMLDivElement>();
  private readonly stackRef = createRef<HTMLDivElement>();
  private readonly moves = new Map<string, Animation>();
  private readonly exits = new Map<string, Animation>();

  getSnapshotBeforeUpdate(): Snapshot | null {
    const stack = this.stackRef.current;
    const root = this.rootRef.current;
    if (!supportsAnimation || !stack || !root) return null;
    return { placements: measure(stack), origin: root.getBoundingClientRect() };
  }

  componentDidUpdate(_props: unknown, _state: unknown, snapshot: Snapshot | null) {
    const stack = this.stackRef.current;
    const root = this.rootRef.current;
    const ghostLayer = this.ghostLayerRef.current;
    if (!snapshot || !stack || !root || !ghostLayer) return;
    const before = snapshot.placements;
    const origin = root.getBoundingClientRect();
    holdGhosts(ghostLayer, snapshot.origin, origin);
    const reduce = prefersReducedMotion();
    const present = new Set<string>();
    for (const [key, el] of keyedChildren(stack)) {
      present.add(key);
      const previous = before.get(key);
      if (previous === undefined) this.enter(key, el, reduce);
      else if (!reduce) this.move(key, el, previous);
    }
    for (const [key, previous] of before) {
      if (!present.has(key)) this.exit(key, previous, origin, ghostLayer, reduce);
    }
  }

  private enter(key: string, el: HTMLElement, reduce: boolean) {
    this.exits.get(key)?.cancel();
    el.animate([reduce ? { opacity: 0 } : { opacity: 0, scale: PRESENCE_FROM_SCALE }, {}], {
      duration: PRESENCE_ENTER_MS,
      easing: EASE_OUT,
    });
  }

  private move(key: string, el: HTMLElement, previous: Placement) {
    const running = this.moves.get(key);
    const home = homeOf(el);
    const unmoved =
      previous.el === el &&
      Math.abs(previous.home.x - home.x) < SETTLED_PX &&
      Math.abs(previous.home.y - home.y) < SETTLED_PX;
    if (running && unmoved) return;
    running?.cancel();
    this.moves.delete(key);
    const now = centerOf(el);
    const dx = previous.x - now.x;
    const dy = previous.y - now.y;
    if (Math.abs(dx) < SETTLED_PX && Math.abs(dy) < SETTLED_PX) {
      el.removeAttribute('data-presence-crossing');
      return;
    }
    const crossing =
      Math.abs(dx) > el.offsetWidth ||
      (running !== undefined && el.hasAttribute('data-presence-crossing'));
    el.toggleAttribute('data-presence-crossing', crossing);
    const animation = el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }], {
      duration: PRESENCE_MOVE_MS,
      easing: EASE_OUT,
      composite: 'add',
    });
    this.moves.set(key, animation);
    const settle = () => {
      if (this.moves.get(key) !== animation) return;
      this.moves.delete(key);
      el.removeAttribute('data-presence-crossing');
    };
    animation.finished.then(settle, settle);
  }

  private exit(
    key: string,
    previous: Placement,
    origin: DOMRect,
    ghostLayer: HTMLElement,
    reduce: boolean,
  ) {
    this.moves.get(key)?.cancel();
    this.moves.delete(key);
    const ghost = ghostOf(previous, origin);
    ghostLayer.append(ghost);
    const from = { opacity: previous.opacity, scale: previous.scale };
    const to = reduce
      ? { opacity: 0, scale: previous.scale }
      : { opacity: 0, scale: PRESENCE_FROM_SCALE };
    const animation = ghost.animate([from, to], {
      duration: PRESENCE_EXIT_MS,
      easing: EASE_OUT,
      fill: 'forwards',
    });
    this.exits.set(key, animation);
    const settle = () => {
      ghost.remove();
      if (this.exits.get(key) === animation) this.exits.delete(key);
    };
    animation.finished.then(settle, settle);
  }

  render() {
    const { empty, children } = this.props;
    return (
      <div
        ref={this.rootRef}
        data-slot={empty ? undefined : 'presence-bar'}
        className={cn('flex items-center', empty ? 'absolute' : 'relative px-1 py-1.5')}
      >
        <div ref={this.stackRef} className="presence-stack flex items-center -space-x-1.5">
          {children}
        </div>
        <div
          ref={this.ghostLayerRef}
          aria-hidden
          inert
          className="presence-stack pointer-events-none absolute inset-0 empty:hidden [-webkit-app-region:no-drag]"
        />
      </div>
    );
  }
}
