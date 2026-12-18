export const ADMITTED_PREVIEW_PATHS = [
  '/__uno.css',
  '/__uno_preflights.css',
  '/__uno_typography.css',
  '/__uno_shortcuts.css',
  '/__uno.css?t=1',
] as const;

export const REFUSED_PREVIEW_PATHS = [
  '/__open-in-editor',
  '/__slidev/slides/1.json',
  '/%5f%5fslidev/slides/1.json',
  '/__mcp',
  '/__uno_other.css',
  '/__uno.css?raw',
  '/@slidev/a__slidev_1.md?import',
  '/@slidev/a__slidev_1.md?import&q=__slidev_2.md',
  '/deck.md__slidev_1.md?import&q=1',
  '/@fs/tmp/deck.md__slidev_1.md?import',
  '/@slidev/title-renderer.md?import&q=__slidev_2.md',
] as const;
