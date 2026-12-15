'use client';

import { type PointerEvent, type ReactNode, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import styles from './collab-window.module.css';

const FOLLOW_EASE = 0.14;
const HOME_X = 0.58;
const HOME_Y = 0.55;

const PEOPLE = {
  maya: { initial: 'M', name: 'Maya', bg: '#f5def7', ink: 'hsl(295 45% 32%)' },
  theo: { initial: 'T', name: 'Theo', bg: '#dce8fa', ink: 'hsl(216 45% 32%)' },
  you: { initial: 'Y', name: 'You', bg: '#f9e1db', ink: 'hsl(12 45% 32%)' },
} as const;

type Person = (typeof PEOPLE)[keyof typeof PEOPLE];

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function UpgradeHero({ copy }: { copy: ReactNode }) {
  const windowRef = useRef<HTMLSpanElement>(null);
  const youRef = useRef<HTMLSpanElement>(null);
  const follow = useRef({ x: 0, y: 0, targetX: 0, targetY: 0, frame: 0 });

  useEffect(() => {
    const state = follow.current;
    return () => cancelAnimationFrame(state.frame);
  }, []);

  function step() {
    const state = follow.current;
    state.x += (state.targetX - state.x) * FOLLOW_EASE;
    state.y += (state.targetY - state.y) * FOLLOW_EASE;
    if (youRef.current) {
      youRef.current.style.transform = `translate(${state.x}px, ${state.y}px)`;
    }
    const settled = Math.abs(state.targetX - state.x) + Math.abs(state.targetY - state.y) <= 0.3;
    state.frame = settled ? 0 : requestAnimationFrame(step);
  }

  function moveYouBy(x: number, y: number) {
    const state = follow.current;
    state.targetX = x;
    state.targetY = y;
    if (state.frame === 0) state.frame = requestAnimationFrame(step);
  }

  function handlePointerMove(event: PointerEvent<HTMLElement>) {
    const appWindow = windowRef.current;
    if (
      !appWindow ||
      event.pointerType !== 'mouse' ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const rect = appWindow.getBoundingClientRect();
    moveYouBy(
      clamp(event.clientX - rect.left, 4, rect.width - 60) - rect.width * HOME_X,
      clamp(event.clientY - rect.top, 4, rect.height - 40) - rect.height * HOME_Y,
    );
  }

  return (
    <section
      className="relative z-20 flex flex-1 items-center px-6 py-[clamp(2rem,6vh,4rem)]"
      onPointerMove={handlePointerMove}
      onPointerLeave={() => moveYouBy(0, 0)}
    >
      <div className="container mx-auto grid grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] items-center gap-[clamp(2.5rem,5vw,4rem)]">
        <div>{copy}</div>
        <div className={styles.stage} aria-hidden="true">
          <span
            ref={windowRef}
            className={cn(
              styles.window,
              'dark:[--border:#2a2a2a] dark:[--card:#171717] dark:[--muted:#232323] dark:[--sidebar:#1c1c1c]',
            )}
          >
            <span className={styles.sidebar}>
              <span className={styles.line} style={{ width: '100%' }} />
              <span className={styles.line} style={{ width: '70%' }} />
              <span className={styles.line} style={{ width: '85%' }} />
            </span>
            <span className={styles.body}>
              <span className={cn(styles.line, styles.title)} />
              <TextLine width="88%" />
              <TextLine width="70%" typing />
              <TextLine width="62%" />
              <TextLine width="88%" />
              <TextLine width="62%" />
              <TextLine width="80%" />
              <TextLine width="54%" />
            </span>
            <span className={styles.avatars}>
              <Avatar person={PEOPLE.maya} />
              <Avatar person={PEOPLE.theo} />
              <Avatar person={PEOPLE.you} joining />
            </span>
            <Cursor person={PEOPLE.maya} className={styles.drift} left="8.5em" top="2.4em" />
            <Cursor person={PEOPLE.theo} className={styles.driftAlt} left="17em" top="3.9em" />
            <Cursor
              ref={youRef}
              person={PEOPLE.you}
              className={styles.you}
              left={`${HOME_X * 100}%`}
              top={`${HOME_Y * 100}%`}
            />
          </span>
          <span className={styles.fade} />
        </div>
      </div>
    </section>
  );
}

function TextLine({ width, typing = false }: { width: string; typing?: boolean }) {
  return (
    <span className={cn(styles.line, styles.text, typing && styles.typing)} style={{ width }} />
  );
}

function Avatar({ person, joining = false }: { person: Person; joining?: boolean }) {
  return (
    <span
      className={cn(styles.avatar, joining && styles.joining)}
      style={{ background: person.bg, color: person.ink }}
    >
      <span>{person.initial}</span>
    </span>
  );
}

function Cursor({
  person,
  className,
  left,
  top,
  ref,
}: {
  person: Person;
  className: string;
  left: string;
  top: string;
  ref?: React.Ref<HTMLSpanElement>;
}) {
  return (
    <span
      ref={ref}
      className={cn(styles.cursor, className)}
      style={{ color: person.ink, left, top }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M4 2.5 20 10l-7 2.2L9.8 19Z"
          style={{ fill: `oklch(from ${person.bg} 0.7 0.13 h)` }}
        />
      </svg>
      <span className={styles.name} style={{ background: person.bg }}>
        {person.name}
      </span>
    </span>
  );
}
