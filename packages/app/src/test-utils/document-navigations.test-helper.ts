import { onTestFinished } from 'vitest';

type DocumentNavigation = {
  readonly type: NavigationType;
  readonly url: string;
};

export type DocumentNavigations = {
  readonly all: readonly DocumentNavigation[];
  readonly urls: () => string[];
};

export function resolvedHref(href: string): string {
  return new URL(href, location.href).href;
}

let recording: DocumentNavigation[] | null = null;
let historyUpdate = false;

function guardTheTestDocument(): void {
  for (const name of ['pushState', 'replaceState'] as const) {
    const update = History.prototype[name];
    History.prototype[name] = function updateInPlace(this: History, ...args) {
      historyUpdate = true;
      try {
        update.apply(this, args);
      } finally {
        historyUpdate = false;
      }
    };
  }
  navigation.addEventListener('navigate', (event) => {
    if (historyUpdate) return;
    recording?.push({ type: event.navigationType, url: event.destination.url });
    event.preventDefault();
  });
}

guardTheTestDocument();

export function recordDocumentNavigations(): DocumentNavigations {
  const all: DocumentNavigation[] = [];
  recording = all;
  onTestFinished(() => {
    if (recording === all) recording = null;
  });
  return { all, urls: () => all.map((entry) => entry.url) };
}
