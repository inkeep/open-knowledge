// FIXTURE — drives `no-raw-route-hash-access.uncached.test.mjs` via shell-out to oxlint. Not part
// of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`,
// and `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// 19 positives, then the adjacent negatives the rule must leave alone.
//
// Comment spelling the shape, which must NOT fire: window.location.hash
declare const route: string;
declare const href: string;
declare const saved: string | null;
declare const flag: boolean;
declare const section: string;
declare const pathname: string;
declare const intent: { hash: string } | undefined;
declare const onChange: () => void;
declare const url: URL;
declare const anchor: HTMLAnchorElement;
declare function hashFromDocName(docName: string): string;
declare function hashFromAssetPath(assetPath: string): string;
declare function toInternalHashHref(target: { docName: string }): string;
declare function signInHref(path: string, hash: string): string;

// POSITIVE 1 — a read.
export const p1 = window.location.hash;

// POSITIVE 2 — a write.
export function p2(): void {
  window.location.hash = route;
}

// POSITIVE 3 — through globalThis.
export const p3 = globalThis.location.hash;

// POSITIVE 4 — through self.
export const p4 = self.location.hash;

// POSITIVE 5 — through document.
export const p5 = document.location.hash;

// POSITIVE 6 — a computed property spelling.
export const p6 = window.location['hash'];

// POSITIVE 7 — a listener added.
window.addEventListener('hashchange', onChange);

// POSITIVE 8 — a listener removed, the event name in a plain template.
window.removeEventListener(`hashchange`, onChange);

// POSITIVE 9 — the bare global listener.
addEventListener('hashchange', onChange);

// POSITIVE 10 — the handler property.
window.onhashchange = onChange;

// POSITIVE 11 — a page opened through a hash helper.
window.location.assign(hashFromDocName(route));

// POSITIVE 12 — a link helper's hash, replacing the entry.
window.location.replace(toInternalHashHref({ docName: route }));

// POSITIVE 13 — a hash helper on one side of ??.
window.location.assign(saved ?? hashFromAssetPath(route));

// POSITIVE 14 — a hash helper in one branch of a conditional.
window.location.assign(flag ? hashFromDocName(route) : href);

// POSITIVE 15 — a hash property read through an optional chain.
window.location.assign(intent?.hash ?? href);

// POSITIVE 16 — a value named hash.
export function p16(hash: string): void {
  window.location.assign(hash);
}

// POSITIVE 17 — a string that starts with #.
window.location.assign('#settings');

// POSITIVE 18 — a hash helper as the history entry's URL.
window.history.pushState(null, '', hashFromDocName(route));

// POSITIVE 19 — a template that starts with # as the history entry's URL.
window.history.replaceState(null, '', `#settings/${section}`);

// NEGATIVE — another part of the same address.
export const n1 = window.location.pathname + window.location.search;

// NEGATIVE — a parsed URL's fragment is not the page's route.
export const n2 = url.hash;

// NEGATIVE — an anchor element's fragment.
export const n3 = anchor.hash;

// NEGATIVE — a bare location, such as a router's location parameter, is outside the rule's reach.
export function n4({ location }: { location: { hash: string } }): string {
  return location.hash;
}

// NEGATIVE — the same listener method for another event.
window.addEventListener('popstate', onChange);

// NEGATIVE — a string spelling the shape.
export const n5 = 'window.location.hash';

// NEGATIVE — a sign-in or launcher navigation to a full address.
window.location.assign(href);

// NEGATIVE — a hash passed into another call, as a sign-in link that keeps the route.
export function n6(hash: string): void {
  window.location.assign(signInHref(route, hash));
}

// NEGATIVE — a history URL built from the path, not from a hash.
window.history.replaceState(null, '', `${pathname}/${route}`);

// NEGATIVE — a history write with no URL.
window.history.replaceState(null, '');

// NEGATIVE — a hash helper in the state argument, not the URL.
window.history.pushState(hashFromDocName(route), '', href);

// NEGATIVE — a string's own replace method.
export const n7 = route.replace('#', '');
