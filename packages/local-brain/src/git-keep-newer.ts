import type { GitHistoryMark, LocalGitFence } from './git-fence.ts';

export interface KeepNewerGate {
  readonly exempt: () => boolean;
}

export interface GitKeepNewerPass extends KeepNewerGate {
  readonly settle: () => void;
}

const NOT_EXEMPT: KeepNewerGate = { exempt: () => false };

export class GitKeepNewer {
  readonly #fence: LocalGitFence | undefined;
  #settled: string | undefined;

  constructor(fence: LocalGitFence | undefined) {
    this.#fence = fence;
  }

  pass(mark: GitHistoryMark): GitKeepNewerPass {
    const fence = this.#fence;
    if (fence === undefined || mark === undefined)
      return {
        ...NOT_EXEMPT,
        settle: () => {
          this.#settled = undefined;
        },
      };
    const changed = mark === null || mark !== this.#settled;
    return {
      exempt: () => changed || !fence.unchanged() || fence.historyMark() !== mark,
      settle: () => {
        this.#settled = mark ?? undefined;
      },
    };
  }

  refresh(): KeepNewerGate {
    const fence = this.#fence;
    return fence === undefined ? NOT_EXEMPT : this.pass(fence.historyMark());
  }
}
