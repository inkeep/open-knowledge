import { getOverflowAncestors } from '@floating-ui/dom';
import { registerBrainScopeReset } from '@/lib/brain-scope';

function inView(shell: Element): boolean {
  const rect = shell.getBoundingClientRect();
  const viewport = shell.ownerDocument.documentElement;
  let top = Math.max(rect.top, 0);
  let bottom = Math.min(rect.bottom, viewport.clientHeight);
  let left = Math.max(rect.left, 0);
  let right = Math.min(rect.right, viewport.clientWidth);
  if (bottom <= top || right <= left) return false;
  for (const ancestor of getOverflowAncestors(shell, [], false)) {
    if (!(ancestor instanceof Element)) continue;
    const bounds = ancestor.getBoundingClientRect();
    const style = getComputedStyle(ancestor);
    if (style.overflowY !== 'visible') {
      const edge = bounds.top + ancestor.clientTop;
      top = Math.max(top, edge);
      bottom = Math.min(bottom, edge + ancestor.clientHeight);
    }
    if (style.overflowX !== 'visible') {
      const edge = bounds.left + ancestor.clientLeft;
      left = Math.max(left, edge);
      right = Math.min(right, edge + ancestor.clientWidth);
    }
    if (bottom <= top || right <= left) return false;
  }
  return true;
}

interface Admission {
  shell: Element;
  start: () => void;
}

function createBatch(onEmpty: () => void) {
  const pending = new Set<Admission>();
  let active: Admission | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (active || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const next =
        Array.from(pending).find((job) => inView(job.shell)) ?? pending.values().next().value;
      if (!next) return;
      active = next;
      pending.delete(next);
      next.start();
    }, 0);
  }

  function dispose() {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    active = undefined;
  }

  return {
    add(job: Admission) {
      pending.add(job);
      schedule();
      return () => {
        if (active === job) active = undefined;
        else if (!pending.delete(job)) return;
        if (pending.size) schedule();
        else if (!active) {
          dispose();
          onEmpty();
        }
      };
    },
    dispose,
  };
}

const batches = new Map<Document, ReturnType<typeof createBatch>>();
registerBrainScopeReset(() => {
  for (const batch of batches.values()) batch.dispose();
  batches.clear();
});

export function scheduleInlineMermaid(shell: Element, start: () => void) {
  const doc = shell.ownerDocument;
  let batch = batches.get(doc);
  if (!batch) {
    batch = createBatch(() => batches.delete(doc));
    batches.set(doc, batch);
  }
  return batch.add({ shell, start });
}
