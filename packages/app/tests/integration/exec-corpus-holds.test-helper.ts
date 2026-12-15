import type { ExecCallDeps } from '../../../server/src/bash/exec-call.ts';

type ExecCorpus = ExecCallDeps['store']['corpus'];

export function holdCorpusReads(base: ExecCorpus, afterRead: () => Promise<void>): ExecCorpus {
  const corpus: ExecCorpus = {
    readStoredHeadsMentioning: (...args) => base.readStoredHeadsMentioning(...args),
    readMirroredHead: async (...args) => {
      const read = await base.readMirroredHead(...args);
      await afterRead();
      return read;
    },
    statStoredHeads: (...args) => base.statStoredHeads(...args),
  };
  const mirroredHeadsMentioning = base.mirroredHeadsMentioning?.bind(base);
  return mirroredHeadsMentioning ? { ...corpus, mirroredHeadsMentioning } : corpus;
}
