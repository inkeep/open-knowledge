import type { CloudUploadPhase } from './cloud-upload-queue-state.ts';

declare function phase(value: CloudUploadPhase): void;

const accepted = { uploadId: 'u', path: 'a.png', totalBytes: 1 } as const;

phase({ kind: 'creating', retrying: true });
phase({ kind: 'creating', retrying: true, backoff: { sleeps: 1 }, importSent: true });

// @ts-expect-error -- the server has accepted an uploading job, so it holds no refused create.
phase({ kind: 'uploading', ...accepted, bytesSent: 0, retrying: true });

// @ts-expect-error -- the server has accepted a completing job, so it holds no refused create.
phase({ kind: 'completing', ...accepted, retrying: true });

phase({ kind: 'waiting', retryAtMs: 1, wasRetrying: true });

// @ts-expect-error -- a waiting job holding a created upload was accepted, so it holds no refused create.
phase({ kind: 'waiting', retryAtMs: 1, upload: accepted, wasRetrying: true });
