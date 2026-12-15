export type ChunkRecoveryCoverage =
  | 'dom-behavioral'
  | 'browser-behavioral'
  | 'e2e-behavioral'
  | 'not-separately-mountable';

export interface ChunkRecoveryBoundary {
  id: string;
  file: string;
  coverage: ChunkRecoveryCoverage;
  testPath?: string;
  surfaceOwning: boolean;
  note: string;
}

export const CHUNK_RECOVERY_BOUNDARIES: readonly ChunkRecoveryBoundary[] = [
  {
    id: 'app-root',
    file: 'src/components/AppErrorBoundary.tsx',
    coverage: 'browser-behavioral',
    testPath: 'tests/foundation/stale-chunk-recovery.browser.test.tsx',
    surfaceOwning: true,
    note: "Last-resort net. Every page root wraps its app in it (main.tsx for the Cloud web root and a desktop window's app, DocumentHostRoot and TerminalWindowRoot for theirs), so every lazy site that no intermediate boundary catches lands here — including the reported LazyTimelineDiffPane crash.",
  },
  {
    id: 'crash-reporting',
    file: 'src/components/AppErrorBoundary.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: "CrashReportingBoundary renders fallback={null} around the desktop-only bug-report UI inside an already-crashed shell, where a chunk failure must stay silent rather than recurse into a second crash screen, so that UI is deliberately outside the recovery contract. It also wraps AddToCloudArrival, which DesktopWindowDialogs mounts outside AppErrorBoundary as the window's host for the move-to-cloud dialog. A chunk failure of that dialog stays with the lazy-surface recovery; any other error from the host, including the non-chunk errors its LazyOverlay rethrows, stops here silently rather than replace the window and the draft it may hold.",
  },
  {
    id: 'document',
    file: 'src/components/DocumentErrorBoundary.tsx',
    coverage: 'browser-behavioral',
    testPath: 'tests/foundation/stale-chunk-recovery.browser.test.tsx',
    surfaceOwning: true,
    note: 'Owns the whole editor surface for a document. Lazy sites in the editor body EditorActivityPool renders (source editor, conflict diff view, Mermaid, Excalidraw and text-doc editors, managed-artifact properties) land here and get the shared stale-chunk copy with a Reload action. The text viewer and the code editors of preview blocks, component properties and unparsed MDX blocks contain their own chunk failures (chunk-failure-fallback). DocPanel and EditorArea lazy panels render outside it. The Comments panel has its own boundary, and a site wrapped in LazyPanel or LazyOverlay belongs to the lazy-surface entry. Every other DocPanel or EditorArea lazy site sits under a bare Suspense and lands at app-root.',
  },
  {
    id: 'chunk-failure-fallback',
    file: 'src/components/ChunkFailureFallback.tsx',
    coverage: 'e2e-behavioral',
    testPath: 'tests/stress/lazy-text-viewer-load-failure.e2e.ts',
    surfaceOwning: false,
    note: "Wraps one lazily loaded CodeMirror surface (the text viewer, and the code editors of preview blocks, component properties and unparsed MDX blocks) so a chunk that fails, for example offline when it was never saved, stays in that surface and says what restores it: the text viewer pane shows the stale-chunk copy with a Reload retry, a property or MDX block shows its text read-only with an alert and Reload, and Edit source shows an error toast instead of the modal. Errors that are not chunk-load failures rethrow to the next boundary. Its E2E file covers both paths and runs in the shared Playwright cells at release time and on pull requests with the ci:full label, not on every pull request. It also wraps the chat renderer of a code block in a comment, where a failed chunk shows the code as plain text with no message; src/comments/CommentMarkdown.code-load-failure.browser.test.tsx covers that path. And it wraps the command palette's Settings group, which the shell supplies as a lazily loaded component, where a failed chunk drops only that group, with no message, and commands keep listing; src/components/CommandPalette.search.browser.test.tsx covers that path.",
  },
  {
    id: 'lazy-surface',
    file: 'src/components/LazySurface.tsx',
    coverage: 'e2e-behavioral',
    testPath: 'tests/stress/lazy-surface-load.e2e.ts',
    surfaceOwning: true,
    note: 'Shared boundary for a dialog or panel that loads when a person opens it: the command palette, the share dialog, the create-brain dialog, the add-to-cloud dialog, the Links, Graph and Timeline tabs and the skill preview. A chunk that fails to load shows the shared stale-chunk title with Reload, in a dialog the person can close for an overlay and in place for a panel, and the rest of the app keeps running. While the device is offline and the server has not answered, the summary says the device is offline instead of naming a newer deploy. Errors that are not chunk-load failures rethrow to the app boundary, except in the window-level move-to-cloud host, where CrashReportingBoundary catches them. Its E2E file runs in the shared Playwright cells at release time and on pull requests with the ci:full label, not on every pull request.',
  },
  {
    id: 'file-timeline-panel',
    file: 'src/components/FilePanel.tsx',
    coverage: 'browser-behavioral',
    testPath: 'src/components/FilePanel.lazy-failure.browser.test.tsx',
    surfaceOwning: true,
    note: 'Wraps the lazily loaded file Timeline in FilePanel, so a chunk that fails stays inside the panel with Reload and the rest of the app keeps running. While the browser reads offline and the server has not answered, the Timeline does not import. Errors that are not chunk-load failures rethrow to the app boundary.',
  },
  {
    id: 'comments-panel',
    file: 'src/comments/CommentsPanelBoundary.tsx',
    coverage: 'browser-behavioral',
    testPath: 'tests/foundation/stale-chunk-recovery.browser.test.tsx',
    surfaceOwning: true,
    note: 'Wraps the lazily loaded Comments panel in CommentsTab, so a failed chunk load stays inside the panel and the rest of the app keeps running. Offline it says the device is offline and offers Try again, which loads the chunk again; online a chunk failure names both a dropped connection and a newer deploy, and offers Try again and Reload.',
  },
  {
    id: 'comments',
    file: 'src/comments/CommentsBoundary.tsx',
    coverage: 'browser-behavioral',
    testPath: 'tests/foundation/stale-chunk-recovery.browser.test.tsx',
    surfaceOwning: false,
    note: 'Contained panel with a single role="alert" paragraph and no action. It still owes classification: a stale chunk must not read as "Comments could not be loaded" with no explanation.',
  },
  {
    id: 'terminal-gate',
    file: 'src/components/TerminalGate.tsx',
    coverage: 'dom-behavioral',
    testPath: 'src/components/TerminalGate.dom.test.tsx',
    surfaceOwning: false,
    note: 'Inline fallback that is not exported, so TerminalGate.dom.test.tsx mounts it through TerminalGate itself with a rejecting lazyWithPreload factory. Shows the shared stale-chunk summary when the failure classifies, and always offers Reload.',
  },
  {
    id: 'diff-presentation-source',
    file: 'src/components/DiffPresentationBody.tsx',
    coverage: 'dom-behavioral',
    testPath: 'src/components/DiffPresentationBody.chunk-failure.dom.test.tsx',
    surfaceOwning: true,
    note: 'Contains a rejected Source lazy module inside the diff body and reuses shared stale-chunk copy with Reload while pane controls remain mounted.',
  },
  {
    id: 'activity-panel-diff',
    file: 'src/components/ActivityPanelDiffView.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'Inline fallback around a lazy diff view; mounting it needs a live provider and a seeded agent session. Covered transitively once the classifier has one definition site.',
  },
  {
    id: 'agent-markdown',
    file: 'src/components/acp/AgentMarkdown.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'Inline fallback inside streamed agent output; mounting it needs an ACP session fixture.',
  },
  {
    id: 'app-header-search',
    file: 'src/components/AppHeader.tsx',
    coverage: 'dom-behavioral',
    testPath: 'src/components/AppHeader.dom.test.tsx',
    surfaceOwning: false,
    note: 'fallback={null} around the header search button. A render failure inside it, including a chunk-load error, hides only the search button and is counted in parse health, so the rest of the header keeps working; AppHeader.dom.test.tsx throws from the search render and asserts that.',
  },
  {
    id: 'jsx-component-view',
    file: 'src/editor/extensions/JsxComponentView.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'ProseMirror node-view boundary; mounting it needs a TipTap editor instance.',
  },
  {
    id: 'diff-jsx-block',
    file: 'src/lib/rendered-diff/diff-jsx-block.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'ProseMirror node-view boundary for a JSX block inside a rendered History or agent-change diff; mounting it needs a TipTap editor instance.',
  },
  {
    id: 'jsx-inline-view',
    file: 'src/editor/extensions/JsxInlineView.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'ProseMirror inline node-view boundary; mounting it needs a TipTap editor instance.',
  },
  {
    id: 'math-inline-view',
    file: 'src/editor/extensions/MathInlineView.tsx',
    coverage: 'not-separately-mountable',
    surfaceOwning: false,
    note: 'ProseMirror inline node-view boundary wrapping a lazy KaTeX renderer; mounting it needs a TipTap editor instance.',
  },
  {
    id: 'cloud-folder-review-diff',
    file: 'src/components/cloud/CloudFolderReviewItem.tsx',
    coverage: 'browser-behavioral',
    testPath: 'src/components/cloud/CloudFolderReviewDialog.details.browser.test.tsx',
    surfaceOwning: false,
    note: 'Wraps the document diff of one folder-review item. A render failure inside it, including a chunk-load error from the diff highlighter, shows the new text as plain text, so the review list and its Apply and Keep paused actions keep working; CloudFolderReviewDialog.details.browser.test.tsx throws a dynamic-import failure from the diff and checks both.',
  },
];

export const LAZY_HOST_FILES: readonly string[] = [
  'src/App.tsx',
  'src/cloud-web/LazyBrainSettingsDialogs.tsx',
  'src/cloud-web/ShellCreateBrainDialog.tsx',
  'src/cloud-web/ShellFrame.tsx',
  'src/comments/CommentMarkdown.tsx',
  'src/comments/CommentsTab.tsx',
  'src/components/AgentsPanel.tsx',
  'src/components/AppHeader.tsx',
  'src/components/CommandPalette.tsx',
  'src/components/DocPanel.tsx',
  'src/components/DiffPresentationBody.tsx',
  'src/components/DocumentPageActions.tsx',
  'src/components/EditorActivityPool.tsx',
  'src/components/EditorArea.tsx',
  'src/components/EditorFooter.tsx',
  'src/components/EditorHeader.tsx',
  'src/components/FilePanel.tsx',
  'src/components/LazyTextViewer.tsx',
  'src/components/McpConsentDialog.tsx',
  'src/components/PropertyWidgets.tsx',
  'src/components/ReportBugDialog.tsx',
  'src/components/SetupWritingNotice.tsx',
  'src/components/SkillsSidebarDock.tsx',
  'src/components/SkillsSidebarSection.tsx',
  'src/components/TerminalGate.tsx',
  'src/components/acp/lazy-thread-view.tsx',
  'src/components/cloud/CloudFolderSafetyPanel.tsx',
  'src/components/cloud/LazyAddToCloudDialog.ts',
  'src/components/desktop-root-app.tsx',
  'src/components/lazy-editor-app.ts',
  'src/components/settings/ColorThemesDisclosure.tsx',
  'src/components/share/DocumentShare.tsx',
  'src/editor/bubble-menu/AskAiSelectionBox.tsx',
  'src/editor/components/Math.tsx',
  'src/editor/components/lazy-code-mirror-surfaces.tsx',
  'src/editor/extensions/MathInlineView.tsx',
  'src/lib/lazy-with-preload.ts',
  'src/main.tsx',
  'src/routes/setup.tsx',
];

export const DYNAMIC_IMPORT_FAILURE_LITERALS: readonly string[] = [
  'dynamically imported module',
  'Importing a module script failed',
  'is not a valid JavaScript MIME type',
  'Unable to preload',
];
