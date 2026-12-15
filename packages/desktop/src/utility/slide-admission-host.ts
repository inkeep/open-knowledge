import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { admitDeckContent } from '../main/slides-preview/admission.ts';
import type {
  SlideAdmissionRequest,
  SlideAdmissionResponse,
} from '../shared/slide-admission-protocol.ts';

export interface SlideAdmissionParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: SlideAdmissionResponse): void;
}

function admissionResponse(request: SlideAdmissionRequest): SlideAdmissionResponse {
  try {
    admitDeckContent(request.content, request.references);
    return { id: request.id, ok: true };
  } catch (error) {
    if (error instanceof SlidePreviewError)
      return {
        id: request.id,
        ok: false,
        diagnostic: error.diagnostic,
        retryable: error.retryable,
      };
    return error instanceof Error
      ? { id: request.id, ok: false, message: error.message, stack: error.stack }
      : { id: request.id, ok: false, message: String(error) };
  }
}

export function setupSlideAdmissionHost(parentPort: SlideAdmissionParentPort): void {
  parentPort.on('message', (event) => {
    parentPort.postMessage(admissionResponse(event.data as SlideAdmissionRequest));
  });
  parentPort.postMessage({ ready: true });
}

const parentPort = (process as NodeJS.Process & { parentPort?: SlideAdmissionParentPort })
  .parentPort;
if (parentPort) {
  excludeWorkingDirectoryFromProgramLookup();
  setupSlideAdmissionHost(parentPort);
}
