import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { SlidevDeckCheck, SlidevProcess } from '../slidev-server.ts';

export function compilingDeckChecks(
  entry: () => string,
  refusedSourceIndex: (content: string) => number | undefined = () => undefined,
): Pick<SlidevProcess, 'onDeckCheck'> {
  return {
    onDeckCheck(notify) {
      const deck = entry();
      let subscribed = true;
      const report = (content: string) => {
        if (!subscribed) return;
        const digest = createHash('sha256').update(content, 'utf8').digest('hex');
        const sourceIndex = refusedSourceIndex(content);
        const check: SlidevDeckCheck =
          sourceIndex === undefined
            ? { digest, admitted: true }
            : { digest, admitted: false, sourceIndex };
        notify(check);
      };
      const published = watch(deck, () => {
        published.close();
        void readFile(deck, 'utf8').then(report, (failure: unknown) => {
          if (subscribed) throw failure;
        });
      });
      return () => {
        subscribed = false;
        published.close();
      };
    },
  };
}

export const silentDeckChecks: Pick<SlidevProcess, 'onDeckCheck'> = {
  onDeckCheck: () => () => undefined,
};
