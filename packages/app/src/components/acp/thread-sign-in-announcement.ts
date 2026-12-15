// precedent #project-scope-as-one-unit app-wide: a claim is keyed by its chat's thread id, which no other brain shares, so keeping it across a brain switch only keeps an unchanged request from being announced again.
const announcedSignInRequests = new Set<string>();

export function claimSignInAnnouncement(requestKey: string): boolean {
  if (announcedSignInRequests.has(requestKey)) return false;
  announcedSignInRequests.add(requestKey);
  return true;
}
