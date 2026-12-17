export type LinkAuditTestTier = 'unit' | 'dom' | 'browser' | 'integration' | 'browser-e2e';

export interface LinkAuditSeamTest {
  path: string;
  tier: LinkAuditTestTier;
}

export interface LinkAuditSeam {
  id: string;
  priority: 'P0' | 'P1';
  owner: string;
  failureClass: string;
  modules: readonly string[];
  tests: readonly LinkAuditSeamTest[];
  requiredTiers: readonly LinkAuditTestTier[];
}

export const LINK_AUDIT_SEAMS: readonly LinkAuditSeam[] = [
  {
    id: 'canonical-occurrence-classification',
    priority: 'P0',
    owner: 'core markdown + server indexes',
    failureClass: 'authored forms disagree across the link graph and write advisories',
    modules: [
      'packages/core/src/markdown/inline-link.ts',
      'packages/core/src/markdown/link-reference-destination.ts',
      'packages/core/src/markdown/non-rendering-contexts.ts',
      'packages/server/src/link-syntax.ts',
      'packages/server/src/local-target-occurrences.ts',
      'packages/server/src/local-target-assessment.ts',
    ],
    tests: [
      {
        path: 'packages/server/src/link-classification-uniformity.test.ts',
        tier: 'integration',
      },
      {
        path: 'packages/server/src/link-syntax.test.ts',
        tier: 'unit',
      },
      {
        path: 'packages/server/src/local-target-occurrences.test.ts',
        tier: 'unit',
      },
    ],
    requiredTiers: ['unit', 'integration'],
  },
  {
    id: 'watcher-backed-target-inventory',
    priority: 'P0',
    owner: 'catalog local targets + folder host write targets',
    failureClass: 'real files are absent from classification or fail to heal after disk events',
    modules: [
      'packages/server/src/catalog-local-targets.ts',
      'packages/server/src/local-write-targets.ts',
      'packages/server/src/local-target-inventory.ts',
      'packages/server/src/local-target-index.ts',
    ],
    tests: [
      {
        path: 'packages/node-sqlite-host/src/link-graph.test.ts',
        tier: 'integration',
      },
      {
        path: 'packages/app/tests/stress/local-target-links.e2e.ts',
        tier: 'browser-e2e',
      },
    ],
    requiredTiers: ['integration', 'browser-e2e'],
  },
  {
    id: 'write-time-agent-advisory',
    priority: 'P0',
    owner: 'write advisor + MCP transport',
    failureClass: 'the write succeeds but the agent receives stale or misclassified link evidence',
    modules: [
      'packages/server/src/write-advisory-links.ts',
      'packages/server/src/write-advisor.ts',
      'packages/server/src/mcp/brain/shared/advise.ts',
      'packages/core/src/schemas/api/agent-write.ts',
    ],
    tests: [
      {
        path: 'packages/app/tests/integration/link-authoring-contract.test.ts',
        tier: 'integration',
      },
      {
        path: 'packages/app/tests/integration/local-text-document-broken-links.test.ts',
        tier: 'integration',
      },
      { path: 'packages/server/src/write-advisory-links.test.ts', tier: 'unit' },
    ],
    requiredTiers: ['unit', 'integration'],
  },
  {
    id: 'links-panel-projection',
    priority: 'P0',
    owner: 'forward-links read + document side panel',
    failureClass: 'one target is reported as different kinds or offers an unsafe recovery action',
    modules: [
      'packages/server/src/link-graph-reads.ts',
      'packages/app/src/components/LinksPanel.tsx',
    ],
    tests: [
      { path: 'packages/app/src/components/LinksPanel.dom.test.tsx', tier: 'dom' },
      {
        path: 'packages/app/tests/stress/local-target-links.e2e.ts',
        tier: 'browser-e2e',
      },
    ],
    requiredTiers: ['dom', 'browser-e2e'],
  },
  {
    id: 'source-and-wysiwyg-parity',
    priority: 'P0',
    owner: 'page list + CodeMirror + TipTap',
    failureClass: 'editor modes disagree or a healed target remains visibly broken',
    modules: [
      'packages/app/src/editor/inline-link-input-rule.ts',
      'packages/app/src/editor/plugins/md-link-source.ts',
      'packages/app/src/editor/plugins/wiki-link-source.ts',
      'packages/app/src/editor/extensions/link-resolution.ts',
      'packages/app/src/editor/link-validation-policy.ts',
      'packages/app/src/components/LinkValidationVisibility.tsx',
      'packages/app/src/settings/sections/BrainPreferencesSection.tsx',
    ],
    tests: [
      { path: 'packages/app/src/editor/plugins/md-link-source.test.ts', tier: 'unit' },
      { path: 'packages/app/src/editor/plugins/wiki-link-source.test.ts', tier: 'unit' },
      { path: 'packages/app/src/editor/extensions/link-resolution.test.ts', tier: 'unit' },
      {
        path: 'packages/app/src/components/LinkValidationVisibility.browser.test.tsx',
        tier: 'browser',
      },
      {
        path: 'packages/app/src/settings/sections/BrainPreferencesSection.browser.test.tsx',
        tier: 'browser',
      },
      {
        path: 'packages/app/tests/stress/local-target-links.e2e.ts',
        tier: 'browser-e2e',
      },
      {
        path: 'packages/app/tests/stress/parenthesized-link-destinations.e2e.ts',
        tier: 'browser-e2e',
      },
    ],
    requiredTiers: ['unit', 'browser', 'browser-e2e'],
  },
  {
    id: 'reserved-log-advisory-policy',
    priority: 'P0',
    owner: 'core reserved identity + server link-advisory policy',
    failureClass:
      'the reserved change-history log is suppressed inconsistently across the write-advisory channels or case-folded onto ordinary documents',
    modules: [
      'packages/core/src/constants/reserved-docs.ts',
      'packages/server/src/link-advisory-policy.ts',
      'packages/server/src/write-advisor.ts',
    ],
    tests: [
      { path: 'packages/core/src/constants/reserved-docs.test.ts', tier: 'unit' },
      { path: 'packages/app/tests/integration/advisory-warnings.test.ts', tier: 'integration' },
    ],
    requiredTiers: ['unit', 'integration'],
  },
  {
    id: 'image-error-state-rendering',
    priority: 'P0',
    owner: 'TipTap image node views + browser asset loader',
    failureClass: 'missing and undecodable images report the wrong severity or escape their layout',
    modules: [
      'packages/app/src/components/ui/loading-image.tsx',
      'packages/app/src/editor/components/image-target-existence.ts',
      'packages/app/src/editor/extensions/bare-html-image-decoration.tsx',
      'packages/app/src/editor/extensions/ImageReferenceView.tsx',
      'packages/app/src/editor/extensions/WikiLinkEmbedImageView.tsx',
    ],
    tests: [
      {
        path: 'packages/app/src/components/ui/loading-image.dom.test.tsx',
        tier: 'dom',
      },
      {
        path: 'packages/app/tests/stress/image-invalid-placeholder.e2e.ts',
        tier: 'browser-e2e',
      },
    ],
    requiredTiers: ['dom', 'browser-e2e'],
  },
  {
    id: 'text-document-link-targets',
    priority: 'P1',
    owner: 'stored link graph + catalog',
    failureClass:
      'text documents are missing as link targets, or their contents become link sources, tags or rename rewrites',
    modules: [
      'packages/server/src/markdown-link-analysis.ts',
      'packages/server/src/link-graph-index.ts',
      'packages/server/src/stored-link-graph.ts',
      'packages/server/src/local-target-inventory.ts',
      'packages/server/src/services/store-rename-references.ts',
    ],
    tests: [
      { path: 'packages/server/src/backlink-index.test.ts', tier: 'unit' },
      {
        path: 'packages/app/tests/integration/local-text-document-links.test.ts',
        tier: 'integration',
      },
      {
        path: 'packages/app/tests/integration/local-text-document-link-contract.test.ts',
        tier: 'integration',
      },
    ],
    requiredTiers: ['unit', 'integration'],
  },
];

export interface LinkAuditCompositionRoot {
  path: string;
  requiredText: string;
  maskingText?: string;
}

export const LINK_AUDIT_COMPOSITION_ROOTS: readonly LinkAuditCompositionRoot[] = [
  {
    path: 'packages/node-sqlite-host/src/local-folder.ts',
    requiredText: 'writeTargets: createLocalWriteTargets(',
  },
  {
    path: 'packages/server/src/brain-runtime.ts',
    requiredText: 'createStoredLinkGraph(options.storedLinkSource, storedLocalTargets)',
  },
  {
    path: 'packages/server/src/link-graph-reads.ts',
    requiredText: 'toForwardLinkAssets(',
    maskingText: 'toForwardLinkAssets([]',
  },
  {
    path: 'packages/app/src/editor/extensions/nested-cm-extensions.ts',
    requiredText: 'createMdLinkSourceExtension(',
  },
  {
    path: 'packages/app/src/App.tsx',
    requiredText: '<LinkValidationVisibility />',
  },
  {
    path: 'packages/app/src/editor/TiptapEditor.tsx',
    requiredText: 'scopeExtensionsToDocument(sharedExtensions,',
  },
  {
    path: 'packages/app/src/components/RenderedDiffView.tsx',
    requiredText: 'scopeExtensionsToDocument(diffExtensions, documentPath)',
  },
  {
    path: 'packages/app/src/editor/extensions/shared.ts',
    requiredText: "  'imageReference',",
  },
];
