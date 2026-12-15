import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { judgeBrainFile } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { errnoCode } from '../main/errno-code.ts';
import {
  type BrainFileAdmissionReply,
  BrainFileAdmissionRequestSchema,
} from '../shared/brain-file-admission-protocol.ts';

export interface BrainFileAdmissionParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: BrainFileAdmissionReply): void;
}

async function answer(
  request: unknown,
  judge: typeof judgeBrainFile,
): Promise<BrainFileAdmissionReply> {
  const { brainFolder, file } = BrainFileAdmissionRequestSchema.parse(request);
  const admission = await judge(brainFolder, file);
  if (admission.kind !== 'undecided') return admission;
  const { cause } = admission;
  const code = errnoCode(cause);
  const described =
    cause instanceof Error
      ? {
          message: cause.message,
          name: cause.name,
          ...(cause.stack === undefined ? {} : { stack: cause.stack }),
        }
      : { message: String(cause) };
  return {
    kind: 'undecided',
    cause: code === undefined ? described : { ...described, code },
  };
}

export function setupBrainFileAdmissionHost(
  port: BrainFileAdmissionParentPort,
  judge: typeof judgeBrainFile = judgeBrainFile,
): void {
  port.on('message', (event) => {
    void answer(event.data, judge).then((reply) => port.postMessage(reply));
  });
  port.postMessage({ ready: true });
}

const parentPort = (process as NodeJS.Process & { parentPort?: BrainFileAdmissionParentPort })
  .parentPort;
if (parentPort) {
  excludeWorkingDirectoryFromProgramLookup();
  setupBrainFileAdmissionHost(parentPort);
}
