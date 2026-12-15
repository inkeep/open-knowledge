import { useRageStreak } from '@/components/blob-run/use-rage-streak';
import { HOME_BLOB_SIZE } from '@/components/home/blob/home-blob-size';
import { OkBlob } from '@/components/OkBlob';
import { MASCOT_VIEW_TRANSITION_NAME } from '@/lib/view-transition';

export function ComposerBlob({ onRageStreak }: { onRageStreak?: () => void }) {
  const handleRage = useRageStreak(() => onRageStreak?.());
  return (
    <div className="pointer-events-none absolute -top-7 end-16 z-0 size-9">
      <OkBlob
        size={HOME_BLOB_SIZE}
        solid
        className="pointer-events-auto [&_.ok-blob-body]:animate-none! [&_.ok-blob-eye]:animate-none!"
        onRage={onRageStreak ? handleRage : undefined}
        style={onRageStreak ? { viewTransitionName: MASCOT_VIEW_TRANSITION_NAME } : undefined}
      />
    </div>
  );
}
