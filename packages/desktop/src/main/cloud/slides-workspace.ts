import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '../desktop-logger.ts';

export async function initializeSlidesWorkspace(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink())
    throw new Error('Invalid private slides workspace');
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^ok-cloud-slidev-[a-zA-Z0-9]+$/.test(entry.name)) {
      try {
        await rm(join(root, entry.name), {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 250,
        });
      } catch (err) {
        getLogger('cloud-slides').warn(
          { event: 'cloud.slides.workspace.cleanup.failed', err, entry: entry.name },
          'Stale preview workspace could not be removed',
        );
      }
    }
  }
}
