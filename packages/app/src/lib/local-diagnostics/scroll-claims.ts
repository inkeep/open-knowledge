const CLAIM_MS = 500;

// precedent #project-scope-as-one-unit app-wide: each scroll container a restore is writing to, until when, so the jump check does not report the restore's own writes.
const claims = new WeakMap<Element, number>();

export function claimScroll(element: Element): void {
  claims.set(element, Math.max(claims.get(element) ?? 0, performance.now() + CLAIM_MS));
}

export function holdScrollClaim(element: Element): () => void {
  claims.set(element, Number.POSITIVE_INFINITY);
  return () => claims.set(element, performance.now() + CLAIM_MS);
}

export function isScrollClaimed(element: Element, now: number): boolean {
  return (claims.get(element) ?? Number.NEGATIVE_INFINITY) >= now;
}
