import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { SlidevDeckCheck, SlidevProcess } from '../slidev-server.ts';

export function compilingDeckChecks(
  entry: () => string,
  refusedSourceIndex: (content: string) => number | undefined = () => undefined,
): Pick<SlidevProcess, 'onDeckCheck'> {
  const listeners = new Set<(check: SlidevDeckCheck) => void>();
  let reported: string | undefined;
  let watching = false;
  const watch = async () => {
    watching = true;
    try {
      while (listeners.size > 0) {
        const content = await readFile(entry(), 'utf8').catch(() => undefined);
        if (content === undefined) return;
        const digest = createHash('sha256').update(content, 'utf8').digest('hex');
        if (digest !== reported) {
          reported = digest;
          const sourceIndex = refusedSourceIndex(content);
          const check: SlidevDeckCheck =
            sourceIndex === undefined
              ? { digest, admitted: true }
              : { digest, admitted: false, sourceIndex };
          for (const notify of listeners) notify(check);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } finally {
      watching = false;
    }
  };
  return {
    onDeckCheck(notify) {
      listeners.add(notify);
      if (!watching) void watch();
      return () => listeners.delete(notify);
    },
  };
}

export const silentDeckChecks: Pick<SlidevProcess, 'onDeckCheck'> = {
  onDeckCheck: () => () => undefined,
};
