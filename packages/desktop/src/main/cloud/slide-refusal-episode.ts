import type { SlidePreviewDiagnostic } from '@inkeep/openknowledge-core/slides-preview';

export interface SlideRefusalEpisode {
  failed(diagnostic: SlidePreviewDiagnostic): boolean;
  succeeded(): boolean;
}

export function slideRefusalEpisode(): SlideRefusalEpisode {
  let failing = false;
  let imageRefusal: string | undefined;
  return {
    failed(diagnostic) {
      const refusal = diagnostic.clearedBy === 'image' ? JSON.stringify(diagnostic) : undefined;
      const recheck = refusal !== undefined && refusal === imageRefusal;
      failing = true;
      imageRefusal = refusal;
      return !recheck;
    },
    succeeded() {
      const recovered = failing;
      failing = false;
      imageRefusal = undefined;
      return recovered;
    },
  };
}
