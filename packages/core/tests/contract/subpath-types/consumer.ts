export type { BrainRole as RootProjectRole } from '@inkeep/openknowledge-core';

import {
  type SlidePreviewCopy,
  SlidePreviewCopySchema,
  type SlidePreviewDiagnostic,
  SlidePreviewError,
  type SlidePreviewSession,
  SlidePreviewSessionSchema,
  type SlidePreviewSource,
  SlidePreviewSourceSchema,
  type SlidePreviewState,
  SlidePreviewStateSchema,
} from '@inkeep/openknowledge-core/slides-preview';

export type {
  ACP_AGENT_HARNESS_CLI_MAP,
  AGENT_REGISTRY,
  AgentId,
  AgentMode,
  ApplyIntent,
  ApplyReport,
  agentIdForHandoffTarget,
  agentIdForTerminalCli,
  assessReadiness,
  BlockedReason,
  buildConnectionsView,
  CONNECTION_ROW_AGENT_IDS,
  ConnectionCell,
  ConnectionRow,
  ConsentClass,
  GuidanceId,
  GuidanceRef,
  getAgentRecord,
  HostSnapshot,
  isAgentDetected,
  KNOWN_HANDOFF_TARGETS,
  PlanConflict,
  parsePathId,
  RequirementAssessment,
  requiresExplicitConsent,
  SatisfierId,
  SurfaceState,
  VISIBLE_HANDOFF_TARGETS,
} from '@inkeep/openknowledge-core/agent-registry';
export type {
  normalizeAttachmentFolderPath,
  resolveUploadPlacement,
} from '@inkeep/openknowledge-core/asset-naming';
export type {
  addsBlankLines,
  bindFrontmatterDoc,
  composeWithDerivedBody,
  FrontmatterBinding,
  FrontmatterSnapshot,
  fnv1aDigest,
  normalizeBridge,
  readFmKeys,
  readFmRegionWithError,
  SynthesisedConflictRegion,
  synthesiseConflictMarkersWithRegions,
} from '@inkeep/openknowledge-core/bridge';
export type {
  APPLY_FAST_DIFF_MAX_BYTES,
  applyFastDiff,
  applyIncrementalDiff,
  replaceKeepingCommonEdges,
  TextEdits,
} from '@inkeep/openknowledge-core/bridge/apply-diff';
export type {
  BridgeComposition,
  ComposeAdjustment,
  composesAmbiguously,
  composeWithDerivedFrontmatter,
  composeWithSourceHead,
} from '@inkeep/openknowledge-core/bridge/compose';
export type {
  bodyEdgeEmpties,
  createMergeBoundarySpace,
  DocBoundarySplit,
  docEdgeRunsDiffer,
  FmBoundarySlotSplit,
  MergeBoundarySpace,
  parsedBodyOf,
  projectMergeBoundarySpace,
  reattachLeadingDocBoundary,
  splitFmBoundarySlot,
  splitLeadingDocBoundary,
  unprojectMergeBoundarySpace,
} from '@inkeep/openknowledge-core/bridge/doc-boundary-space';
export type { fnv1aDigest as hashUtilFnv1aDigest } from '@inkeep/openknowledge-core/bridge/hash-util';
export type {
  BugReportConsent,
  bugReportItemsFor,
} from '@inkeep/openknowledge-core/bug-report-consent';
export type {
  canRecordScreen,
  ScreenRecording,
  ScreenRecordingStart,
  startScreenRecording,
} from '@inkeep/openknowledge-core/bug-report-recorder';
export type {
  clampToCodeUnits,
  mapControlCharactersToSpace,
  stripInvisibleCharacters,
} from '@inkeep/openknowledge-core/bug-report-sidecar/note-content';
export type {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  ClientVersionTokenFields,
  clientVersionHeaders,
  clientVersionTokenFields,
} from '@inkeep/openknowledge-core/client-version';
export type {
  ACCOUNT_DELETION_ROUTES,
  AccountDeletionBlocker,
  AccountDeletionBlockerBody,
  AccountDeletionPreview,
  AccountDeletionPreviewBody,
  AccountDeletionRefusalBody,
  isAccountDeletionRefusalCode,
} from '@inkeep/openknowledge-core/cloud-account-deletion';
export type { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
export type {
  COMMAND_IDENTITIES,
  CommandContext,
  CommandIdentity,
  evaluateCommandAvailability,
} from '@inkeep/openknowledge-core/commands/command-identity';
export type {
  commentLeafText,
  commentQuoteText,
} from '@inkeep/openknowledge-core/comments/leaf-text';
export type {
  contextEvidenceFloor,
  contextMatchScore,
  findAllPassages,
  PassageMatch,
  rewriteCeiling,
} from '@inkeep/openknowledge-core/comments/passage-match';
export type {
  CommentThreadAnchor,
  captureCommentThreadAnchors,
  reattachCommentThreadMarks,
} from '@inkeep/openknowledge-core/comments/thread-mark-bridge';
export type {
  evictStaleEntries,
  FLASH_DEBOUNCE_MS,
  FLASH_DURATION_MS,
  hasNewEntries,
} from '@inkeep/openknowledge-core/constants/activity';
export type {
  brainSkillContentDocName,
  CC1_CONTRACT_VERSION,
  externalSkillFileLiveDocName,
  externalSkillLiveDocName,
  isExternalSkillDocName,
  isManagedArtifactDocName,
  MANAGED_ARTIFACT_SCOPES,
  ManagedArtifactScope,
  parseBrainSkillBundleDoc,
  parseExternalSkillDocName,
  parseGlobalSkillBundleDoc,
  parseManagedArtifactName,
  SYSTEM_DOC_NAME,
  skillFileLiveDocName,
  skillLiveDocName,
} from '@inkeep/openknowledge-core/constants/cc1';
export type { CHROME_BG_DARK, CHROME_BG_LIGHT } from '@inkeep/openknowledge-core/constants/chrome';
export type {
  codeLanguageForExtension,
  EDITABLE_TEXT_EXTRA_LANGUAGE,
  isEditableTextDocFile,
} from '@inkeep/openknowledge-core/constants/code-languages';
export type { CreateNewBannerKind } from '@inkeep/openknowledge-core/constants/create-new-banner';
export type {
  CREATE_NEW_BRAIN_FAILURE_REASONS,
  CreateNewBrainFailureReason,
} from '@inkeep/openknowledge-core/constants/create-new-brain-reason';
export type { DesktopNotificationTextKey } from '@inkeep/openknowledge-core/constants/desktop-notification-text';
export type { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
export type {
  DOCUMENT_OPEN_BYTE_LIMIT,
  isDocumentOverOpenByteLimit,
  TEXT_DOC_OPEN_BYTE_LIMIT,
} from '@inkeep/openknowledge-core/constants/document-open';
export type {
  EDITOR_LABELS,
  EDITOR_PROJECT_SKILL_ROOT,
  EDITOR_USER_SKILL_ROOT,
  EditorId,
  RESERVED_PROJECT_SKILL_NAME,
  receivesProjectIntegrationWrite,
  STABLE_EDITOR_PROJECT_CONFIG_PATH,
} from '@inkeep/openknowledge-core/constants/editors';
export type {
  detectEmbeddedHostFromBrowser,
  EmbeddedHost,
} from '@inkeep/openknowledge-core/constants/embedded-host';
export type {
  isOrphanMode,
  ORPHAN_MODES,
  OrphanMode,
} from '@inkeep/openknowledge-core/constants/graph';
export type { MANUAL_CHECK_NOTICE_EXPIRY_MS } from '@inkeep/openknowledge-core/constants/manual-update-check';
export type {
  OPEN_KNOWLEDGE_MCP_WRITE_TOOLS,
  SERVER_TIMEOUT_ERROR_PREFIX,
  SERVER_UNREACHABLE_ERROR_PREFIX,
} from '@inkeep/openknowledge-core/constants/mcp';
export type { classifyMcpLauncherEntry } from '@inkeep/openknowledge-core/constants/mcp-launcher';
export type {
  OPEN_KNOWLEDGE_DISCORD_URL,
  OPEN_KNOWLEDGE_DOCS_URL,
  OPEN_KNOWLEDGE_GITHUB_URL,
} from '@inkeep/openknowledge-core/constants/menu-labels';
export type { NativeMenuLabelKey } from '@inkeep/openknowledge-core/constants/native-menu-labels';
export type { OK_USER_HOME_AUTH_FILE } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
export type { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
export type {
  PREVIEW_EMBED_STARTERS,
  PreviewEmbedStarter,
} from '@inkeep/openknowledge-core/constants/preview-embed-starters';
export type { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core/constants/preview-theme-tokens';
export type {
  DESKTOP_PRODUCTS,
  desktopChannelLabel,
} from '@inkeep/openknowledge-core/constants/product';
export type {
  SAVED_THEME_SUFFIX_CONTEXT,
  SAVED_THEME_SUFFIX_TEXT,
} from '@inkeep/openknowledge-core/constants/saved-theme-suffix-text';
export type {
  AGENTS_SKILLS_ROOT,
  isSkillRefCandidate,
  OPENKNOWLEDGE_PLUGINS_REPO,
  OPENKNOWLEDGE_SKILLS_REPO,
  PACK_SKILL_PREFIX,
  SKILL_REF_RE,
} from '@inkeep/openknowledge-core/constants/skills';
export type {
  UNINSTALL_FEEDBACK_EMAIL_MAX_LEN,
  UNINSTALL_FEEDBACK_NOTE_MAX_LEN,
  UNINSTALL_FEEDBACK_REASONS,
  UninstallFeedbackReason,
} from '@inkeep/openknowledge-core/constants/uninstall-feedback';
export type {
  ALLOWED_IMAGE_MIME_TYPES,
  ASSET_EXTENSIONS,
  AUDIO_EXTENSIONS,
  DEFAULT_DEDUP_UI,
  DEFAULT_EMIT_FORMAT,
  EXECUTABLE_BLOCKLIST_EXTENSIONS,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  INLINE_RENDERABLE_EXTENSIONS,
  InlineAssetMediaKind,
  isExcalidrawDocFile,
  isMarkdownDocFile,
  isMermaidDocFile,
  mediaKindForSidebarAssetExtension,
  VIDEO_EXTENSIONS,
  WIKI_EMBED_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
export type {
  betaBuildVersion,
  cloudOriginSchema,
  compile,
  DesktopBuild,
  decodeDesktopBuild,
  requireMatchingBuild,
} from '@inkeep/openknowledge-core/desktop-build';
export type {
  DocumentSaveNotice,
  DocumentSavesRefusedReason,
  documentSavesRefusalClearedNotice,
  documentSavesRefusedNotice,
  parseDocumentSaveNotice,
} from '@inkeep/openknowledge-core/document-save-notices';
export type { CodeBlockFidelity } from '@inkeep/openknowledge-core/extensions/code-block-fidelity';
export type {
  collectFootnoteIdentifiers,
  findFootnoteDefinitionInsertPos,
  nextFootnoteIdentifier,
} from '@inkeep/openknowledge-core/extensions/footnote-reference';
export type {
  FM_FENCE_LINE_RE,
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
export type { ImageReferenceFidelity } from '@inkeep/openknowledge-core/extensions/image-reference-fidelity';
export type { ImageSrcFidelity } from '@inkeep/openknowledge-core/extensions/image-src-fidelity';
export type { JsxComponent } from '@inkeep/openknowledge-core/extensions/jsx-component';
export type { JsxInline } from '@inkeep/openknowledge-core/extensions/jsx-inline';
export type {
  isAllowedLinkUri,
  LinkFidelity,
  LinkStyle,
} from '@inkeep/openknowledge-core/extensions/link-fidelity';
export type { MathInline } from '@inkeep/openknowledge-core/extensions/math-inline';
export type { RawMdxFallback } from '@inkeep/openknowledge-core/extensions/raw-mdx-fallback';
export type { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
export type { Tag } from '@inkeep/openknowledge-core/extensions/tag';
export type {
  getWikiLinkText,
  normalizeNullableString,
  parseWikiLink,
  WikiLink,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
export type { WikiLinkEmbed } from '@inkeep/openknowledge-core/extensions/wiki-link-embed';
export type {
  FrontmatterValidationError,
  fieldErrorsFromError,
} from '@inkeep/openknowledge-core/frontmatter/errors';
export type { parseFrontmatterRecord } from '@inkeep/openknowledge-core/frontmatter/record';
export type {
  FrontmatterMap,
  FrontmatterPatch,
  FrontmatterType,
  FrontmatterValue,
  frontmatterValuesEqual,
  inferType,
  isFrontmatterValueEmpty,
  RESERVED_FRONTMATTER_KEY,
} from '@inkeep/openknowledge-core/frontmatter/schema';
export type {
  extractFrontmatterTags,
  FRONTMATTER_TAG_GRAMMAR_HINT,
  FRONTMATTER_TAG_VALUE_RE,
  isValidFrontmatterTagValue,
} from '@inkeep/openknowledge-core/frontmatter/tags';
export type {
  diffFrontmatter,
  FrontmatterDelta,
  PropertyChange,
} from '@inkeep/openknowledge-core/frontmatter-diff';
export type {
  AssembleHandoffPromptInput,
  assembleHandoffPrompt,
  buildClaudeUrl,
  buildCodexUrl,
  buildCursorUrl,
  buildPosixCliLaunch,
  buildStartupInjectionBytes,
  buildWindowsCliLaunch,
  ComposeSelection,
  CreateScenario,
  composeAskPrompt,
  composeCreatePrompt,
  composeEmptySpacePrompt,
  composeFilePrompt,
  composeFolderPrompt,
  composeSelectionPrompt,
  composeSkillPrompt,
  composeTerminalBareLaunchPrompt,
  composeThreadBareLaunchPrompt,
  DocContext,
  HandoffFailureReason,
  HandoffOutcome,
  HandoffPayload,
  HandoffScope,
  HandoffTarget,
  InstallState,
  OK_TERMINAL_SURFACE_PREAMBLE,
  OK_THREAD_SURFACE_PREAMBLE,
  PromptTransport,
  quoteDroppedTerminalPath,
  shellSingleQuote,
  startupInjectionFor,
  TargetData,
  TERMINAL_CLI_IDS,
  TERMINAL_CLIS,
  TerminalCli,
  TerminalLaunchCommand,
  WindowsShellFamily,
  withSkillPointer,
} from '@inkeep/openknowledge-core/handoff';
export type { readBrowserLanguages } from '@inkeep/openknowledge-core/i18n/browser-locale-provider';
export type { localeDirection } from '@inkeep/openknowledge-core/i18n/direction';
export type {
  AUTO_DETECTABLE_LOCALES,
  LanguagePreference,
  PICKER_LOCALES,
  SUPPORTED_LOCALES,
  SupportedLocale,
} from '@inkeep/openknowledge-core/i18n/locales';
export type {
  FALLBACK_LOCALE,
  resolveLocale,
} from '@inkeep/openknowledge-core/i18n/resolve-locale';
export type {
  FinalSegment,
  LinkResolution,
  LinkStore,
  MAX_LINK_HOPS,
  resolveLinkPath,
} from '@inkeep/openknowledge-core/link-resolution';
export type {
  BUG_REPORT_ATTACHMENT_CONTENT_TYPES,
  BUG_REPORT_ATTACHMENT_EXTENSIONS,
  BUG_REPORT_SCREENSHOT_ZIP_ENTRY,
  isBugReportAgentChatEntry,
  isBugReportAttachmentEntry,
  isBugReportCrashDumpEntry,
  MAX_BUG_REPORT_ATTACHMENTS,
  MAX_BUG_REPORT_ATTACHMENTS_TOTAL_BYTES,
  OkBugReportCrashDetectedEvent,
  OkBugReportListRow,
  OkBugReportScreenshot,
  OkBugReportSendMetadata,
  OkBugReportSendResult,
  OkImageAttachmentContentType,
  ReportBundleSummary,
} from '@inkeep/openknowledge-core/logger-types';
export type {
  LOGGER_OWNED_FIELDS,
  parseStructuredConsoleMessage,
  RENDERER_LOG_MAX_BATCH_BYTES,
  RENDERER_LOG_MAX_ENTRIES,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
  truncateLogMessage,
} from '@inkeep/openknowledge-core/logging/renderer-log';
export type { scrubSecrets } from '@inkeep/openknowledge-core/logging/secret-scrub';
export type {
  createMachineTransitionLog,
  MachineTransitionLog,
  MachineTransitionLogger,
} from '@inkeep/openknowledge-core/machine-transition-log';
export type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
export type {
  selectFenceChar,
  widenFenceLength,
} from '@inkeep/openknowledge-core/markdown/code-fence';
export type {
  HtmlPayloadTooLargeError,
  htmlToMdast,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/markdown/html-to-mdast';
export type {
  MarkdownLinkMatch,
  MatchMarkdownLinksOptions,
  markdownLinkScanner,
  matchMarkdownLinks,
  matchWikiLinks,
  ReferenceUses,
  readMarkdownLinkAt,
  readWikiLinkAt,
  unwrapAngleHref,
  WikiLinkMatch,
} from '@inkeep/openknowledge-core/markdown/inline-link';
export type {
  markdownToHtml,
  mdastToHtml,
} from '@inkeep/openknowledge-core/markdown/mdast-to-html';
export type {
  isNonRenderingRange,
  MaskableLine,
  maskNonRenderingContextLines,
  maskNonRenderingContexts,
  skipInlineCode,
} from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
export type { markdownToPlainText } from '@inkeep/openknowledge-core/markdown/plain-text';
export type {
  holdsWikiLabel,
  isRawHtmlBlock,
  plainComponentChildren,
  RawHtmlInline,
  RawHtmlMark,
  rawComponentChildren,
  withoutHtmlTags,
} from '@inkeep/openknowledge-core/markdown/raw-html';
export type { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
export type { isRepresentationAttribute } from '@inkeep/openknowledge-core/markdown/representation-attributes';
export type { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
export type {
  isRelativeUrl,
  isSafeUrl,
  SAFE_URL_SCHEME_RE,
  SAFE_URL_SCHEMES,
} from '@inkeep/openknowledge-core/markdown/safe-url';
export type {
  stripTrailingEdge,
  trimTrailingSpacesAndTabs,
} from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
export type { INLINE_TAG_VALUE_RE } from '@inkeep/openknowledge-core/markdown/tag-promotion';
export type {
  incrementBlockGripClickSelectFailed,
  incrementJsxActionAborted,
  incrementJsxArrowNodeSelectFailed,
  incrementJsxAutoConvertFailed,
  incrementJsxAutoConvertSucceeded,
  incrementJsxChromeDeleteFailed,
  incrementJsxKeyboardDeleteFailed,
  incrementJsxMoveFailed,
  incrementJsxPopoverCloseRestoreFailed,
  incrementJsxPropDropped,
  incrementJsxRenderFailure,
  incrementJsxStuckCopyFailed,
  incrementJsxStuckDeleteFailed,
  JsxNodeAction,
} from '@inkeep/openknowledge-core/metrics/parse-health';
export type {
  extractDeclaredPageTitle,
  extractFirstHeading,
  extractPageTitle,
} from '@inkeep/openknowledge-core/page-title';
export type { registerNativeProcessStartReader } from '@inkeep/openknowledge-core/process-identity';
export type { actionRefusalDetails } from '@inkeep/openknowledge-core/public-api/action-refusal';
export type {
  BrainActionCurrency,
  BrainActionDeniedError,
} from '@inkeep/openknowledge-core/public-api/brain-action-denied';
export type {
  BrainActionPermission,
  BrainAuthorizationDecision,
  BrainAuthorizationDecisionSchema,
  BrainCapabilities,
  BrainPermissionCapabilitiesSchema,
  BrainPermissionSchema,
  BrainRevisionSchema,
  BrainRole,
  BrainRoleSchema,
  brainCapabilityPermissions,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
export type {
  AddDocumentAccessInputSchema,
  DocumentAccessChange,
  DocumentAccessChangeSchema,
  DocumentAccessConflictSchema,
  DocumentAccessEntry,
  DocumentAccessEntrySchema,
  DocumentAccessList,
  DocumentAccessListInput,
  DocumentAccessListInputSchema,
  DocumentAccessListSchema,
  DocumentAccessServiceChangeInput,
  DocumentAccessServiceChangeInputSchema,
  DocumentDirectRoleSchema,
  DocumentIdSchema,
  RemoveDocumentAccessInputSchema,
} from '@inkeep/openknowledge-core/public-api/document-access';
export type {
  SearchBudgetReason,
  SearchRefusedError,
} from '@inkeep/openknowledge-core/public-api/search-refused';
export type {
  WARNING_CODE_MEANINGS,
  WARNING_CODES,
  WARNING_PAGES_URL,
  WarningCode,
} from '@inkeep/openknowledge-core/public-api/warning-codes';
export type {
  RecordingInputLog,
  startRecordingInputLog,
} from '@inkeep/openknowledge-core/recording-input-log';
export type {
  RecordingPerformance,
  startRecordingPerformance,
} from '@inkeep/openknowledge-core/recording-performance';
export type { createRegistry } from '@inkeep/openknowledge-core/registry';
export type {
  JsxComponentMeta,
  PropDef,
  PropDefString,
} from '@inkeep/openknowledge-core/registry/types';
export type {
  FileRoute,
  fileRouteOfName,
  isWholeFileUtf8,
  NAME_ONLY_SCOPE,
  OUT_OF_SCOPE_REASONS,
  OutOfScopeReason,
  RoutedFile,
  RouteScope,
  RouteVerdict,
  routeAndAdmit,
  routedBytes,
  ScopeRefusal,
} from '@inkeep/openknowledge-core/route-admit';
export type {
  AgentIntegrationsApplySuccessSchema,
  BacklinkCountsSuccessSchema,
  BacklinkEntry,
  BacklinksSuccessSchema,
  BrokenLinkSuppression,
  ClientLogEntry,
  ConflictContentSuccess,
  ConflictContentSuccessSchema,
  ConflictEntryWire,
  ConflictsSuccessSchema,
  CreateFolderSuccessSchema,
  CreatePageSuccessSchema,
  DeletePathSuccessSchema,
  DocumentContentSchema,
  DocumentListEntry,
  DocumentListEntrySchema,
  DuplicatePathSuccess,
  DuplicatePathSuccessSchema,
  ForwardLinkAsset,
  ForwardLinkEntry,
  ForwardLinksSuccess,
  ForwardLinksSuccessSchema,
  HubEntry,
  HubsSuccessSchema,
  interpretSkillMoveFailure,
  isSkillMoveRetainedDestinationCode,
  LinkGraphSuccessSchema,
  normalizeApiWarnings,
  OrphanEntry,
  OrphansSuccessSchema,
  PrincipalSuccessSchema,
  ProblemDetails,
  ProblemDetailsSchema,
  ProblemType,
  RenamedAssetMapping,
  RenamedDocMapping,
  RenamePathSuccessSchema,
  ResolveStrategyWire,
  SavedThemeListEntry,
  SavedThemeScheme,
  SavedThemeSchemeSchema,
  SKILL_NAME_REGEX,
  SkillFrontmatter,
  SkillInstallWarningCode,
  SkillMoveFailureOutcome,
  SkillOrigin,
  SkillScope,
  SkillsImportBulkSuccess,
  SkillsListEntry,
  SkillsListSuccessSchema,
  SkillsReimportBulkSuccess,
  UploadAssetSuccess,
  UploadAssetSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
export type {
  CC1_CHANNEL_DISK_ACK,
  CC1DerivedViewPayload,
  CC1DerivedViewPayloadSchema,
  CC1DiskAckPayloadSchema,
  CC1ServerInfoPayload,
  CC1ServerInfoPayloadSchema,
  DerivedViewChannel,
  DerivedViewChannelSchema,
} from '@inkeep/openknowledge-core/schemas/cc1';
export type {
  BrainSearchCorpus,
  BrainSearchDocument,
  BrainSearchKind,
  brainSearchBasename,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  MAX_BRAIN_SEARCH_LIMIT,
  searchBrainCorpus,
} from '@inkeep/openknowledge-core/search/brain-search';
export type {
  isSecretBearingFile,
  isSecretPath,
  pathHasSecretBearingDirSegment,
  ReadFileHead,
  SECRET_FILE_HEAD_BYTES,
} from '@inkeep/openknowledge-core/secret-paths';
export type {
  isSkillInstallTarget,
  SkillInstallTarget,
  SkillTargetEditor,
  SkillTargetEditorSchema,
  SkillUserTargetEditor,
  SkillUserTargetEditorSchema,
} from '@inkeep/openknowledge-core/skill-targets/schema';
export type {
  isRegistryShorthandSource,
  parseSkillsShWebsiteSource,
  parseSource,
} from '@inkeep/openknowledge-core/skills-catalog/acquire/source-spec';
export type {
  CatalogSkill,
  PluginBundleMetadata,
  PluginSourceMetadata,
  SkillDetail,
  SkillDiscover,
  SkillPreview,
  SkillRefResolution,
  SkillSearchResult,
  SkillsInstalledSuccess,
  SkillsSearchSuccess,
} from '@inkeep/openknowledge-core/skills-catalog/schema';
export type { catalogRawScopeToOkScope } from '@inkeep/openknowledge-core/skills-catalog/scope';
export type {
  ALWAYS_ON_TOKEN_BUDGET,
  estimateSkillCost,
  ON_TRIGGER_TOKEN_BUDGET,
  SkillCostTiers,
} from '@inkeep/openknowledge-core/skills-catalog/skill-cost';
export type {
  isLocalSkillSource,
  parseSkillsShCatalogSource,
  skillsShSkillLinks,
} from '@inkeep/openknowledge-core/skills-catalog/source-fields';
export type { StoredKeyPairs } from '@inkeep/openknowledge-core/stored-brain-keys';
export type {
  DEFAULT_TERMINAL_PLACEMENT,
  MIN_TERMINAL_RIGHT_WIDTH,
  normalizeTerminalPlacement,
  normalizeTerminalRightWidth,
  PREFERRED_TERMINAL_RIGHT_WIDTH,
  TerminalPlacement,
} from '@inkeep/openknowledge-core/terminal-layout';
export type {
  AnsiSlotName,
  BASE16_SLOT_ROLES,
  BASE16_SLOTS,
  Base16Palette,
  Base16ParseError,
  Base16Scheme,
  Base16Slot,
  base16ToTokens,
  base16ToYaml,
  contrastRatio,
  isBase16Hex,
  MINIMUM_CONTRAST_RATIO,
  mixHex,
  nearestReading,
  parseBase16Scheme,
  relativeLuminance,
} from '@inkeep/openknowledge-core/theme/base16';
export type {
  ColorThemeSelection,
  ColorThemeSelectionInput,
  deriveSavedThemeName,
  generateColorThemesCss,
  isDarkTheme,
  parseSavedThemeId,
  renderThemeBlock,
  resolveColorThemeSelection,
  resolveModePreference,
  resolveThemePlugin,
  THEME_PLUGINS,
  ThemePlugin,
} from '@inkeep/openknowledge-core/theme/theme-plugins';
export type {
  AgentFlashEntry,
  AgentPresenceEntry,
  AwarenessState,
  AwarenessUser,
  isPresenceSentinelDocName,
} from '@inkeep/openknowledge-core/types/awareness';
export type { Identity } from '@inkeep/openknowledge-core/types/identity';
export type { Principal } from '@inkeep/openknowledge-core/types/principal';
export type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
export type {
  OkUninstallBridge,
  UNINSTALL_RESULT_WAIT_TIMEOUT_MS,
  UninstallBrainRow,
  UninstallDispatchResult,
  UninstallIntent,
  UninstallNoticeChecklistItem,
  UninstallNoticeScreen,
  UninstallScreenSpec,
} from '@inkeep/openknowledge-core/uninstall-bridge';
export type {
  encodeNameForLink,
  escapeNameForDisplay,
  stripNameForDownload,
} from '@inkeep/openknowledge-core/unsafe-name-characters';
export type { userAgentLabel } from '@inkeep/openknowledge-core/user-agent';
export type {
  atomicWriteFile,
  atomicWriteFileSync,
} from '@inkeep/openknowledge-core/util/atomic-yaml-write';
export type { boundedCauseCode } from '@inkeep/openknowledge-core/util/cause-code';
export type {
  isHiddenDocName,
  isProjectSkillBundlePath,
} from '@inkeep/openknowledge-core/util/doc-name';
export type {
  excludeWorkingDirectoryFromProgramLookup,
  isProgramLookupSwitch,
  withReceivedProgramLookup,
} from '@inkeep/openknowledge-core/util/windows-program-lookup';
export type { toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
export type {
  ChunkedInsertError,
  chunkedYTextInsert,
} from '@inkeep/openknowledge-core/utils/chunked-insert';
export type { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
export type { rewriteEmbedUrl } from '@inkeep/openknowledge-core/utils/embed-url-rewrite';
export type { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
export type { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
export type { getGitHubStars } from '@inkeep/openknowledge-core/utils/github-stars';
export type {
  graphemePrefix,
  graphemeSuffix,
} from '@inkeep/openknowledge-core/utils/grapheme-clip';
export type { scanHeadingLine } from '@inkeep/openknowledge-core/utils/heading-scan';
export type {
  AGENT_ICON_COLORS,
  AGENT_ICON_COLORS_DARK,
  colorFromSeed,
  computeInitials,
  deriveIconColor,
  formatPresenceLabel,
  getIdentity,
  HUMAN_COLORS,
  iconFromClientName,
  SYSTEM_WRITER_DISPLAY_NAMES,
} from '@inkeep/openknowledge-core/utils/identity';
export type {
  assertNeverLinkTarget,
  buildRelativeMarkdownHref,
  ClassifiedLinkTarget,
  classifyMarkdownHref,
  DocLinkTarget,
  extractAssetExtension,
  isExternalHref,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
export type { localIsoDate } from '@inkeep/openknowledge-core/utils/local-iso-date';
export type { isLoomUrl, parseLoomUrl } from '@inkeep/openknowledge-core/utils/loom-embed';
export type { parsePdfAnchor } from '@inkeep/openknowledge-core/utils/pdf-anchor';
export type { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
export type { formatRelativeAge } from '@inkeep/openknowledge-core/utils/relative-time';
export type { decodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
export type { sanitizeFolderName } from '@inkeep/openknowledge-core/utils/sanitize-folder-name';
export type {
  getHeadingSlug,
  HeadingEntry,
  toWikiLinkSlug,
  wikiLinkHref,
} from '@inkeep/openknowledge-core/utils/slug';
export type {
  DependencySlug,
  dependencySlug,
  IdentityKey,
  identityKey,
  leafKey,
  TARGET_IDENTITY,
  TargetKind,
} from '@inkeep/openknowledge-core/utils/target-identity';
export type {
  asTargetNamespace,
  createTargetNamespace,
  isTargetNamespace,
  MutableTargetNamespace,
  resolveName,
  TargetMatch,
  TargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
export type { isVimeoUrl } from '@inkeep/openknowledge-core/utils/vimeo-embed';
export type {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  buildWikiLinkAssetTargetKeys,
  getWikiLinkResolutionCandidates,
  isResolvedWikiLinkTarget,
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTarget,
  resolveWikiLinkTargetDocName,
  WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
export type {
  ParsedYouTubeUrl,
  parseYouTubeUrl,
} from '@inkeep/openknowledge-core/utils/youtube-embed';
export function parseSlidePreviewContracts(
  source: unknown,
  session: unknown,
  state: unknown,
  copy: unknown,
): {
  source: SlidePreviewSource;
  session: SlidePreviewSession;
  state: SlidePreviewState;
  copy: SlidePreviewCopy;
  diagnostic: SlidePreviewDiagnostic;
} {
  const parsedState = SlidePreviewStateSchema.parse(state);
  return {
    source: SlidePreviewSourceSchema.parse(source),
    session: SlidePreviewSessionSchema.parse(session),
    state: parsedState,
    copy: SlidePreviewCopySchema.parse(copy),
    diagnostic:
      parsedState.diagnostic ?? new SlidePreviewError({ code: 'runtime' }, false).diagnostic,
  };
}

export type {
  FileEntryLocatorSchema,
  FileEntryMetadataSchema,
} from '@inkeep/openknowledge-core/public-api/file-entry';
