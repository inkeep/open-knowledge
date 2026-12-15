import type { TraceEvent } from 'just-bash/browser';
import type { ExecSearchLiteral } from '../exec-search-literal.ts';

export class SearchLiterals {
  private searches = 0;
  private prefiltered = 0;

  readonly trace = (event: TraceEvent): void => {
    if (event.name !== 'compile' || (event.category !== 'grep' && event.category !== 'rg')) return;
    this.searches++;
    if (event.details?.literalPrefilter === true) this.prefiltered++;
  };

  share(): ExecSearchLiteral | undefined {
    if (this.searches === 0) return undefined;
    if (this.prefiltered === this.searches) return 'all';
    return this.prefiltered === 0 ? 'none' : 'some';
  }
}
