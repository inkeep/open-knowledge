type SkillsRevisionListener = (revision: string | undefined, read: number) => void;

const listeners = new Set<SkillsRevisionListener>();
let reads = 0;

export function serverSkillsRevisionReads(): number {
  return reads;
}

export function startServerSkillsRevisionRead(): (revision: string | undefined) => void {
  reads += 1;
  const read = reads;
  return (revision) => {
    for (const listener of listeners) listener(revision, read);
  };
}

export function subscribeServerSkillsRevision(listener: SkillsRevisionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
