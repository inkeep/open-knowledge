import { rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrainHrefBase } from '@inkeep/openknowledge-core/utils/asset-href';
import { downloadFilesRead } from './files-read.ts';

export interface FilesReadDownload {
  readonly brain: BrainHrefBase;
  readonly token: string;
  readonly path: string;
  readonly size: number;
}

export async function download(input: FilesReadDownload, destination: string): Promise<void> {
  const result = await downloadFilesRead(
    {
      content: [{ type: 'text', text: 'served' }],
      structuredContent: {
        filesRead: [{ path: input.path, type: 'application/octet-stream', size: input.size }],
      },
    },
    {
      access: async () => ({ ok: true, brain: input.brain, token: input.token }),
      fetch,
      signal: new AbortController().signal,
    },
  );
  const [entry] = (result.structuredContent as { filesRead: Record<string, unknown>[] }).filesRead;
  const localPath = entry?.localPath;
  if (typeof localPath !== 'string')
    throw new Error(`files read saved nothing: ${JSON.stringify(entry)}`);
  await rename(localPath, destination);
  await rm(dirname(localPath), { recursive: true, force: true });
}
