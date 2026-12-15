import { AssetUploadPlaceholder, PendingLocalAsset } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { useMediaRecovery } from '@/hooks/use-media-recovery';
import { useFramedAssetRender, useLocalCopyAttempt } from './asset-render-source';
import { useAssetFileName, useAssetRequest } from './asset-upload-view';

interface AudioProps {
  src?: string;
  controls?: boolean;
  autoplay?: boolean;
  title?: string;
  muted?: boolean;
  loop?: boolean;
  preload?: 'none' | 'metadata' | 'auto';
}

function resolveControls(controls: boolean | undefined): boolean {
  return controls !== false;
}

export function Audio(props: AudioProps) {
  const { local, frame } = useFramedAssetRender(props.src);
  const fileName = useAssetFileName(props.src);
  if (frame.kind === 'refused') return null;
  if (frame.kind === 'not-shared') return <MediaNotShared className="my-2" />;
  const ready = <ReadyAudio {...props} local={local} />;
  if (frame.kind === 'bare') return ready;
  if (frame.kind === 'placeholder')
    return <AssetUploadPlaceholder view={frame.view} fileName={fileName} className="my-2" />;
  return (
    <PendingLocalAsset view={frame.view} fileName={fileName} block>
      {ready}
    </PendingLocalAsset>
  );
}

function ReadyAudio(props: AudioProps & { local: string | undefined }) {
  const request = useAssetRequest(props.src);
  const localCopy = useLocalCopyAttempt(props.local);
  const src = localCopy.local ?? request.href;
  const link = localCopy.local === undefined ? request.link : null;
  const controls = resolveControls(props.controls);
  const { mediaRef, status, retry, tabIndex } = useMediaRecovery<HTMLAudioElement>(
    src,
    controls,
    link,
  );
  if (request.failed && localCopy.local === undefined)
    return (
      <MediaUnavailable
        className="my-2"
        onRetry={() => {
          const cancelFocus = retry();
          void request.retry().then((result) => {
            if (result.isError) cancelFocus();
          });
        }}
      />
    );
  if (status === 'gave-up') {
    return <MediaUnavailable className="my-2" onRetry={retry} />;
  }
  return (
    <audio
      key={link?.attempt}
      ref={mediaRef}
      className="ok-audio"
      src={src}
      onError={() => {
        if (localCopy.local !== undefined) localCopy.fail(localCopy.local);
      }}
      title={props.title}
      controls={controls}
      tabIndex={tabIndex}
      autoPlay={props.autoplay}
      loop={props.loop}
      muted={props.muted}
      preload={props.preload}
    />
  );
}
