export type IncomingChange =
  | { readonly kind: 'move'; readonly docId: string; readonly from: string }
  | {
      readonly kind: 'leave';
      readonly docId: string;
      readonly from: string;
      readonly heldBy: readonly IncomingRef[];
    }
  | { readonly kind: 'arrive'; readonly documentPath: string; readonly at: string };

export type IncomingRef = { readonly docId: string } | { readonly documentPath: string };

export interface IncomingCustody {
  readonly localPath: (docId: string) => string | null;
  readonly heldAt: (relPath: string) => boolean;
  readonly stuck: (docId: string) => boolean;
  readonly stuckName: (documentPath: string) => boolean;
}

type ChangeState = 'waiting' | 'stuck' | 'landed';

type HolderVerdicts = Map<readonly IncomingRef[], boolean>;

function keyOf(ref: IncomingRef): string {
  return 'docId' in ref ? `doc:${ref.docId}` : `name:${ref.documentPath}`;
}

export class IncomingChanges {
  readonly #custody: IncomingCustody;
  #estimate: number | null;
  readonly #changes = new Map<string, IncomingChange>();
  readonly #stuck = new Set<string>();

  constructor(custody: IncomingCustody, estimate: number) {
    this.#custody = custody;
    this.#estimate = estimate;
  }

  track(changes: Iterable<IncomingChange>): void {
    this.#estimate = null;
    const holders: HolderVerdicts = new Map();
    for (const change of changes) {
      const key = keyOf(change);
      this.#changes.set(key, change);
      this.#check(key, holders);
    }
  }

  drop(ref: IncomingRef): void {
    const key = keyOf(ref);
    this.#changes.delete(key);
    this.#stuck.delete(key);
  }

  settle(ref: IncomingRef): void {
    this.#check(keyOf(ref), new Map());
  }

  settleAll(): void {
    const holders: HolderVerdicts = new Map();
    for (const key of this.#changes.keys()) this.#check(key, holders);
  }

  get remaining(): number {
    if (this.#estimate !== null) return this.#estimate;
    let moving = 0;
    let arriving = 0;
    let leaving = 0;
    for (const [key, change] of this.#changes) {
      if (this.#stuck.has(key)) continue;
      if (change.kind === 'move') moving += 1;
      else if (change.kind === 'arrive') arriving += 1;
      else leaving += 1;
    }
    return moving + Math.max(arriving, leaving);
  }

  #check(key: string, holders: HolderVerdicts): void {
    const change = this.#changes.get(key);
    if (change === undefined) return;
    const state = this.#stateOf(change, holders);
    if (state === 'landed') this.drop(change);
    else if (state === 'stuck') this.#stuck.add(key);
    else this.#stuck.delete(key);
  }

  #stateOf(change: IncomingChange, holders: HolderVerdicts): ChangeState {
    if (change.kind === 'arrive') {
      if (this.#custody.heldAt(change.at)) return 'landed';
      return this.#custody.stuckName(change.documentPath) ? 'stuck' : 'waiting';
    }
    if (this.#custody.localPath(change.docId) !== change.from) return 'landed';
    if (this.#custody.stuck(change.docId)) return 'stuck';
    if (change.kind === 'leave' && this.#heldOnlyByStuck(change.heldBy, holders)) return 'stuck';
    return 'waiting';
  }

  #heldOnlyByStuck(heldBy: readonly IncomingRef[], holders: HolderVerdicts): boolean {
    const known = holders.get(heldBy);
    if (known !== undefined) return known;
    const verdict = heldBy.length > 0 && heldBy.every(this.#refStuck);
    holders.set(heldBy, verdict);
    return verdict;
  }

  readonly #refStuck = (ref: IncomingRef): boolean =>
    'docId' in ref ? this.#custody.stuck(ref.docId) : this.#custody.stuckName(ref.documentPath);
}
