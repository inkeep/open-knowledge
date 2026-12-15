import { OkBlob } from '@/components/OkBlob';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { HOME_BLOB_SIZE } from './home-blob-size';
import type { HomeBlob } from './use-home-blob';

export function HomeBlobPeek({ blob }: { blob: HomeBlob }) {
  const { spot } = blob;
  const reduced = useReducedMotion();
  return (
    <div
      ref={spot}
      data-testid={blob.mode === 'hidden' ? 'home-blob-peek' : undefined}
      className="ok-home-blob-peek-spot pointer-events-none absolute -top-7 end-16 z-0 size-9"
    >
      {blob.mode !== 'hidden' ? null : (
        <div
          className={
            reduced
              ? 'ok-home-blob-peek pointer-events-auto'
              : 'ok-home-blob-peek pointer-events-auto cursor-grab touch-none'
          }
          data-watching={blob.watching || undefined}
          onPointerDown={
            reduced
              ? undefined
              : (event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  blob.release(spot.current?.getBoundingClientRect(), {
                    pointerId: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    t: event.timeStamp,
                  });
                }
          }
        >
          <OkBlob
            size={HOME_BLOB_SIZE}
            solid
            onTap={() => blob.release(spot.current?.getBoundingClientRect())}
          />
        </div>
      )}
    </div>
  );
}
