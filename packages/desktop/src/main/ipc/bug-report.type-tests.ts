import { type ImageAssetUpload, uploadFeedbackImageAsset } from './bug-report.ts';

const base = new URL('https://openknowledge.ai');
const image: ImageAssetUpload = {
  bytes: new Uint8Array(1),
  contentType: 'image/png',
  filename: 'screenshot.png',
};
void uploadFeedbackImageAsset(base, image);

void uploadFeedbackImageAsset(base, {
  bytes: new Uint8Array(1),
  // @ts-expect-error -- the feedback attachment endpoint takes images, never a screen recording.
  contentType: 'video/webm',
  filename: 'recording.webm',
});
