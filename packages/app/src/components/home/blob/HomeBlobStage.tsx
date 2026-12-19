import { type ReactNode, useEffect, useRef } from 'react';
import { useRageStreak } from '@/components/blob-run/use-rage-streak';
import { MASCOT_OUTLINE_PATH } from '@/components/mascot-outline';
import { OkBlob } from '@/components/OkBlob';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { useBlobDrag } from './gestures/use-blob-drag';
import { useDoubleTap } from './gestures/use-double-tap';
import { HOME_BLOB_SIZE } from './home-blob-size';
import { BACKDROP_PATH } from './motion/blob-skin';
import { PERCH_ATTRIBUTE } from './motion/perches';
import { useBlobMotion } from './motion/use-blob-motion';
import { BlobRunPanel } from './run/BlobRunPanel';
import { BlobBubble } from './speech/BlobBubble';
import { useBlobSpeech } from './speech/use-blob-speech';
import type { HomeBlob } from './use-home-blob';

const TOP_LEFT = { left: 0, top: 0 } as const;

export function HomeBlobStage({
  blob,
  children,
  onRageStreak,
  viewTransitionName,
}: {
  blob: HomeBlob;
  children: ReactNode;
  onRageStreak: (() => void) | undefined;
  viewTransitionName?: string;
}) {
  const reduced = useReducedMotion();
  const out = blob.mode === 'out';
  const hovered = useRef<Element | null>(null);
  const { line, say } = useBlobSpeech();
  const onRage = useRageStreak(onRageStreak);
  const doubleTap = useDoubleTap(blob.goHome);
  const { stage, shell, figure, outline, backdrop, bubble, rig } = useBlobMotion({
    blob,
    size: HOME_BLOB_SIZE,
    enabled: out && !reduced,
    hovered,
    say,
  });
  const drag = useBlobDrag(rig, {
    onGrab: () => {
      blob.stayOut();
      say('grab', null, 0.5);
    },
    onThrow: (fast) => {
      if (fast) say('throw', null, 0.9);
    },
  });
  const { homing, arrivedHome } = blob;
  useEffect(() => {
    if (reduced && homing) arrivedHome();
  }, [reduced, homing, arrivedHome]);

  if (blob.mode === 'running') return <BlobRunPanel onClose={blob.stopRunning} />;

  return (
    <div
      ref={stage}
      className="relative"
      onPointerOver={(event) => {
        const target = event.target instanceof Element ? event.target : null;
        const perch = target?.closest(`[${PERCH_ATTRIBUTE}]`) ?? null;
        if (perch === hovered.current) return;
        hovered.current = perch;
        if (perch !== null && out) blob.stayOut();
      }}
      onPointerLeave={() => {
        hovered.current = null;
      }}
    >
      {children}
      {out ? (
        <>
          <div
            ref={shell}
            data-testid="home-blob-out"
            className={
              reduced
                ? 'absolute -top-9 left-1/2 z-20 size-9 -translate-x-1/2'
                : 'absolute z-20 size-9 touch-none'
            }
            style={reduced ? undefined : TOP_LEFT}
            {...(reduced ? {} : drag)}
          >
            <div ref={figure} className="origin-bottom" style={{ viewTransitionName }}>
              <OkBlob
                size={HOME_BLOB_SIZE}
                onTap={() => {
                  blob.poke();
                  doubleTap.tap();
                }}
                onRage={() => {
                  doubleTap.cancel();
                  onRage();
                }}
                skin={
                  <>
                    <path ref={backdrop} d={BACKDROP_PATH} className="ok-blob-backdrop" />
                    <path ref={outline} d={MASCOT_OUTLINE_PATH} className="ok-blob-body" />
                  </>
                }
              />
            </div>
          </div>
          <BlobBubble ref={bubble} line={line} />
        </>
      ) : null}
    </div>
  );
}
