import { ImageReferenceFidelity } from '@inkeep/openknowledge-core/extensions/image-reference-fidelity';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { ImageReferenceView } from './ImageReferenceView';

export const ImageReference = ImageReferenceFidelity.extend<{ documentPath: string }>({
  addOptions() {
    return {
      ...this.parent?.(),
      documentPath: '',
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageReferenceView);
  },
});
