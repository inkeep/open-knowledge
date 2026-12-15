import { ImageSrcFidelity } from '@inkeep/openknowledge-core/extensions/image-src-fidelity';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { ImageInlineZoomView } from './ImageInlineZoomView';

export const ImageInlineZoom = ImageSrcFidelity.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ImageInlineZoomView);
  },
});
