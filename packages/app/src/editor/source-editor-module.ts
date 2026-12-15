export function loadSourceEditorModule() {
  return import('./SourceEditor');
}

export function preloadSourceEditorModule(): void {
  loadSourceEditorModule().catch(() => {});
}
