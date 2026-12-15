// precedent #project-scope-as-one-unit app-wide: holds keydown events weakly, only for the dispatch that marked them
const escapesHandledAbove = new WeakSet<Event>();

// precedent #project-scope-as-one-unit app-wide: the documents whose root already notes handled Escapes, one listener each for the page's life
const watchedDocuments = new WeakSet<Document>();

function noteEscapeHandledAbove(event: KeyboardEvent): void {
  if (event.key === 'Escape' && event.defaultPrevented) {
    escapesHandledAbove.add(event);
  }
}

export function watchEscapesHandledAbove(doc: Document): void {
  if (watchedDocuments.has(doc)) return;
  watchedDocuments.add(doc);
  doc.documentElement.addEventListener('keydown', noteEscapeHandledAbove, true);
}

export function escapeHandledAbove(event: Event): boolean {
  return escapesHandledAbove.has(event);
}
