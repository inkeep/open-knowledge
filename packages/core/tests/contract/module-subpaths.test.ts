import { readFileSync } from 'node:fs';
import * as root from '@inkeep/openknowledge-core';
import * as accountNameSubpath from '@inkeep/openknowledge-core/account-name';
import * as agentRegistrySubpath from '@inkeep/openknowledge-core/agent-registry';
import * as assetNamingSubpath from '@inkeep/openknowledge-core/asset-naming';
import * as backgroundHostControlFolderSyncSubpath from '@inkeep/openknowledge-core/background-host/control/folder-sync';
import * as backgroundHostControlLocalBrainCreateSubpath from '@inkeep/openknowledge-core/background-host/control/local-brain-create';
import * as brainDiscoverySubpath from '@inkeep/openknowledge-core/brain-discovery';
import * as brainReadsSubpath from '@inkeep/openknowledge-core/brain-reads';
import * as brainToolSchemasSubpath from '@inkeep/openknowledge-core/brain-tool-schemas';
import * as bridgeSubpath from '@inkeep/openknowledge-core/bridge';
import * as bridgeApplyDiffSubpath from '@inkeep/openknowledge-core/bridge/apply-diff';
import * as bridgeComposeSubpath from '@inkeep/openknowledge-core/bridge/compose';
import * as bridgeDocBoundarySpaceSubpath from '@inkeep/openknowledge-core/bridge/doc-boundary-space';
import * as bridgeHashUtilSubpath from '@inkeep/openknowledge-core/bridge/hash-util';
import * as browserTraceSubpath from '@inkeep/openknowledge-core/browser-trace';
import * as bugReportConsentSubpath from '@inkeep/openknowledge-core/bug-report-consent';
import * as bugReportRecorderSubpath from '@inkeep/openknowledge-core/bug-report-recorder';
import * as bugReportSidecarNoteContentSubpath from '@inkeep/openknowledge-core/bug-report-sidecar/note-content';
import * as caseFoldSubpath from '@inkeep/openknowledge-core/case-fold';
import * as clientVersionSubpath from '@inkeep/openknowledge-core/client-version';
import * as cloudAccountDeletionSubpath from '@inkeep/openknowledge-core/cloud-account-deletion';
import * as cloudBrainUrlSubpath from '@inkeep/openknowledge-core/cloud-brain-url';
import * as cloudDesktopLinkSubpath from '@inkeep/openknowledge-core/cloud-desktop-link';
import * as cloudPageRouteSubpath from '@inkeep/openknowledge-core/cloud-page-route';
import * as cloudRequestHeadersSubpath from '@inkeep/openknowledge-core/cloud-request-headers';
import * as collaborationReconnectSubpath from '@inkeep/openknowledge-core/collaboration-reconnect';
import * as commandsCommandIdentitySubpath from '@inkeep/openknowledge-core/commands/command-identity';
import * as commentsAnchorSearchSubpath from '@inkeep/openknowledge-core/comments/anchor-search';
import * as commentsLeafTextSubpath from '@inkeep/openknowledge-core/comments/leaf-text';
import * as commentsPassageMatchSubpath from '@inkeep/openknowledge-core/comments/passage-match';
import * as commentsThreadMarkBridgeSubpath from '@inkeep/openknowledge-core/comments/thread-mark-bridge';
import * as constantsActivitySubpath from '@inkeep/openknowledge-core/constants/activity';
import * as constantsAssetLinksSubpath from '@inkeep/openknowledge-core/constants/asset-links';
import * as constantsCc1Subpath from '@inkeep/openknowledge-core/constants/cc1';
import * as constantsChromeSubpath from '@inkeep/openknowledge-core/constants/chrome';
import * as constantsCloudSkillRootsSubpath from '@inkeep/openknowledge-core/constants/cloud-skill-roots';
import * as constantsCodeLanguagesSubpath from '@inkeep/openknowledge-core/constants/code-languages';
import * as constantsCreateNewBannerSubpath from '@inkeep/openknowledge-core/constants/create-new-banner';
import * as constantsCreateNewBrainReasonSubpath from '@inkeep/openknowledge-core/constants/create-new-brain-reason';
import * as constantsDesktopNotificationTextSubpath from '@inkeep/openknowledge-core/constants/desktop-notification-text';
import * as constantsDocExtensionsSubpath from '@inkeep/openknowledge-core/constants/doc-extensions';
import * as constantsDocLifecycleSubpath from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import * as constantsDocumentOpenSubpath from '@inkeep/openknowledge-core/constants/document-open';
import * as constantsEditorsSubpath from '@inkeep/openknowledge-core/constants/editors';
import * as constantsEmbeddedHostSubpath from '@inkeep/openknowledge-core/constants/embedded-host';
import * as constantsGraphSubpath from '@inkeep/openknowledge-core/constants/graph';
import * as constantsManualUpdateCheckSubpath from '@inkeep/openknowledge-core/constants/manual-update-check';
import * as constantsMcpSubpath from '@inkeep/openknowledge-core/constants/mcp';
import * as constantsMcpLauncherSubpath from '@inkeep/openknowledge-core/constants/mcp-launcher';
import * as constantsMenuLabelsSubpath from '@inkeep/openknowledge-core/constants/menu-labels';
import * as constantsNativeMenuLabelsSubpath from '@inkeep/openknowledge-core/constants/native-menu-labels';
import * as constantsOpenknowledgeDirSubpath from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import * as constantsOpenknowledgeUserHomeSubpath from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import * as constantsPreviewEmbedStartersSubpath from '@inkeep/openknowledge-core/constants/preview-embed-starters';
import * as constantsPreviewThemeTokensSubpath from '@inkeep/openknowledge-core/constants/preview-theme-tokens';
import * as constantsProductSubpath from '@inkeep/openknowledge-core/constants/product';
import * as constantsSavedThemeSuffixTextSubpath from '@inkeep/openknowledge-core/constants/saved-theme-suffix-text';
import * as constantsSkillsSubpath from '@inkeep/openknowledge-core/constants/skills';
import * as constantsUninstallFeedbackSubpath from '@inkeep/openknowledge-core/constants/uninstall-feedback';
import * as constantsUploadSubpath from '@inkeep/openknowledge-core/constants/upload';
import * as customComponentsSubpath from '@inkeep/openknowledge-core/custom-components';
import * as desktopBuildSubpath from '@inkeep/openknowledge-core/desktop-build';
import * as docRouteSubpath from '@inkeep/openknowledge-core/doc-route';
import * as documentPathSubpath from '@inkeep/openknowledge-core/document-path';
import * as documentSaveNoticesSubpath from '@inkeep/openknowledge-core/document-save-notices';
import * as extensionsCodeBlockFidelitySubpath from '@inkeep/openknowledge-core/extensions/code-block-fidelity';
import * as extensionsCommentThreadMarkSubpath from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import * as extensionsFootnoteReferenceSubpath from '@inkeep/openknowledge-core/extensions/footnote-reference';
import * as extensionsFrontmatterSubpath from '@inkeep/openknowledge-core/extensions/frontmatter';
import * as extensionsImageReferenceFidelitySubpath from '@inkeep/openknowledge-core/extensions/image-reference-fidelity';
import * as extensionsImageSrcFidelitySubpath from '@inkeep/openknowledge-core/extensions/image-src-fidelity';
import * as extensionsJsxComponentSubpath from '@inkeep/openknowledge-core/extensions/jsx-component';
import * as extensionsJsxInlineSubpath from '@inkeep/openknowledge-core/extensions/jsx-inline';
import * as extensionsLinkFidelitySubpath from '@inkeep/openknowledge-core/extensions/link-fidelity';
import * as extensionsMathInlineSubpath from '@inkeep/openknowledge-core/extensions/math-inline';
import * as extensionsRawMdxFallbackSubpath from '@inkeep/openknowledge-core/extensions/raw-mdx-fallback';
import * as extensionsSharedSubpath from '@inkeep/openknowledge-core/extensions/shared';
import * as extensionsTagSubpath from '@inkeep/openknowledge-core/extensions/tag';
import * as extensionsUserMentionSubpath from '@inkeep/openknowledge-core/extensions/user-mention';
import * as extensionsWikiLinkSubpath from '@inkeep/openknowledge-core/extensions/wiki-link';
import * as extensionsWikiLinkEmbedSubpath from '@inkeep/openknowledge-core/extensions/wiki-link-embed';
import * as frontmatterErrorsSubpath from '@inkeep/openknowledge-core/frontmatter/errors';
import * as frontmatterRecordSubpath from '@inkeep/openknowledge-core/frontmatter/record';
import * as frontmatterSchemaSubpath from '@inkeep/openknowledge-core/frontmatter/schema';
import * as frontmatterTagsSubpath from '@inkeep/openknowledge-core/frontmatter/tags';
import * as frontmatterDiffSubpath from '@inkeep/openknowledge-core/frontmatter-diff';
import * as handoffSubpath from '@inkeep/openknowledge-core/handoff';
import * as htmlToMarkdownSubpath from '@inkeep/openknowledge-core/html-to-markdown';
import * as i18nBrowserLocaleProviderSubpath from '@inkeep/openknowledge-core/i18n/browser-locale-provider';
import * as i18nDirectionSubpath from '@inkeep/openknowledge-core/i18n/direction';
import * as i18nLocalesSubpath from '@inkeep/openknowledge-core/i18n/locales';
import * as i18nResolveLocaleSubpath from '@inkeep/openknowledge-core/i18n/resolve-locale';
import * as linkResolutionSubpath from '@inkeep/openknowledge-core/link-resolution';
import * as loggerTypesSubpath from '@inkeep/openknowledge-core/logger-types';
import * as loggingRendererLogSubpath from '@inkeep/openknowledge-core/logging/renderer-log';
import * as loggingSecretScrubSubpath from '@inkeep/openknowledge-core/logging/secret-scrub';
import * as machineTransitionLogSubpath from '@inkeep/openknowledge-core/machine-transition-log';
import * as markdownSubpath from '@inkeep/openknowledge-core/markdown';
import * as markdownCodeFenceSubpath from '@inkeep/openknowledge-core/markdown/code-fence';
import * as markdownEntityRefGuardSubpath from '@inkeep/openknowledge-core/markdown/entity-ref-guard';
import * as markdownHtmlToMdastSubpath from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import * as markdownInlineLinkSubpath from '@inkeep/openknowledge-core/markdown/inline-link';
import * as markdownMdastToHtmlSubpath from '@inkeep/openknowledge-core/markdown/mdast-to-html';
import * as markdownNonRenderingContextsSubpath from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import * as markdownParserReservationsSubpath from '@inkeep/openknowledge-core/markdown/parser-reservations';
import * as markdownPlainTextSubpath from '@inkeep/openknowledge-core/markdown/plain-text';
import * as markdownRawHtmlSubpath from '@inkeep/openknowledge-core/markdown/raw-html';
import * as markdownReferenceLabelSubpath from '@inkeep/openknowledge-core/markdown/reference-label';
import * as markdownRepresentationAttributesSubpath from '@inkeep/openknowledge-core/markdown/representation-attributes';
import * as markdownResolveImageUrlSubpath from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import * as markdownSafeUrlSubpath from '@inkeep/openknowledge-core/markdown/safe-url';
import * as markdownStripTrailingEdgeSubpath from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import * as markdownTagPromotionSubpath from '@inkeep/openknowledge-core/markdown/tag-promotion';
import * as metricsParseHealthSubpath from '@inkeep/openknowledge-core/metrics/parse-health';
import * as namesSubpath from '@inkeep/openknowledge-core/names';
import * as namespaceOrderSubpath from '@inkeep/openknowledge-core/namespace/order';
import * as notificationsApiSubpath from '@inkeep/openknowledge-core/notifications-api';
import * as pageTitleSubpath from '@inkeep/openknowledge-core/page-title';
import * as processIdentitySubpath from '@inkeep/openknowledge-core/process-identity';
import * as protocolVersionSubpath from '@inkeep/openknowledge-core/protocol-version';
import * as publicApi from '@inkeep/openknowledge-core/public-api';
import * as publicApiActionRefusalSubpath from '@inkeep/openknowledge-core/public-api/action-refusal';
import * as publicApiAnswerSubpath from '@inkeep/openknowledge-core/public-api/answer';
import * as publicApiAuthzPermissionsSubpath from '@inkeep/openknowledge-core/public-api/authz-permissions';
import * as publicApiBrainActionDeniedSubpath from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import * as publicApiBrainAuthorizationRefusalSubpath from '@inkeep/openknowledge-core/public-api/brain-authorization-refusal';
import * as publicApiPermissionsSubpath from '@inkeep/openknowledge-core/public-api/brain-permissions';
import * as publicApiRoutesSubpath from '@inkeep/openknowledge-core/public-api/brain-routes';
import * as publicApiCapabilitiesSubpath from '@inkeep/openknowledge-core/public-api/capabilities';
import * as publicApiDocumentAccessSubpath from '@inkeep/openknowledge-core/public-api/document-access';
import * as publicApiDocumentPermissionsSubpath from '@inkeep/openknowledge-core/public-api/document-permissions';
import * as publicApiErrorAnswerSubpath from '@inkeep/openknowledge-core/public-api/error-answer';
import * as publicApiErrorCausesSubpath from '@inkeep/openknowledge-core/public-api/errors/causes';
import * as publicApiErrorNamesSubpath from '@inkeep/openknowledge-core/public-api/errors/names';
import * as publicApiFileEntrySubpath from '@inkeep/openknowledge-core/public-api/file-entry';
import * as publicApiFileTransferRoutesSubpath from '@inkeep/openknowledge-core/public-api/file-transfer-routes';
import * as publicApiGuardRefusalsSubpath from '@inkeep/openknowledge-core/public-api/guard-refusals';
import * as publicApiImportRecordsSubpath from '@inkeep/openknowledge-core/public-api/import-records';
import * as publicApiRequestIdSubpath from '@inkeep/openknowledge-core/public-api/request-id';
import * as publicApiSchemasSubpath from '@inkeep/openknowledge-core/public-api/schemas';
import * as publicApiSearchRefusedSubpath from '@inkeep/openknowledge-core/public-api/search-refused';
import * as publicApiSessionHeadersSubpath from '@inkeep/openknowledge-core/public-api/session-headers';
import * as publicApiWarningCodesSubpath from '@inkeep/openknowledge-core/public-api/warning-codes';
import * as publicApiWorkspaceEntitlementStateSubpath from '@inkeep/openknowledge-core/public-api/workspace-entitlement-state';
import * as publishCardSubpath from '@inkeep/openknowledge-core/publish-card';
import * as recordingInputLogSubpath from '@inkeep/openknowledge-core/recording-input-log';
import * as recordingPerformanceSubpath from '@inkeep/openknowledge-core/recording-performance';
import * as registrySubpath from '@inkeep/openknowledge-core/registry';
import * as registryTypesSubpath from '@inkeep/openknowledge-core/registry/types';
import * as resourceIdsSubpath from '@inkeep/openknowledge-core/resource-ids';
import * as routeAdmitSubpath from '@inkeep/openknowledge-core/route-admit';
import * as schemasApiSubpath from '@inkeep/openknowledge-core/schemas/api';
import * as schemasCc1Subpath from '@inkeep/openknowledge-core/schemas/cc1';
import * as schemasCustomComponentsSubpath from '@inkeep/openknowledge-core/schemas/custom-components';
import * as searchBrainSearchSubpath from '@inkeep/openknowledge-core/search/brain-search';
import * as secretPathsSubpath from '@inkeep/openknowledge-core/secret-paths';
import * as serverBarrel from '@inkeep/openknowledge-core/server';
import * as settingsSubpath from '@inkeep/openknowledge-core/settings';
import * as shellBridgeSubpath from '@inkeep/openknowledge-core/shell-bridge';
import * as skillTargetsSchemaSubpath from '@inkeep/openknowledge-core/skill-targets/schema';
import * as skillsCatalogSourceSpecSubpath from '@inkeep/openknowledge-core/skills-catalog/acquire/source-spec';
import * as skillsCatalogBuiltinSkillSubpath from '@inkeep/openknowledge-core/skills-catalog/builtin-skill';
import * as skillsCatalogBundleHashSubpath from '@inkeep/openknowledge-core/skills-catalog/bundle-hash';
import * as skillsCatalogCompanionBytesSubpath from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import * as skillsCatalogSchemaSubpath from '@inkeep/openknowledge-core/skills-catalog/schema';
import * as skillsCatalogScopeSubpath from '@inkeep/openknowledge-core/skills-catalog/scope';
import * as skillsCatalogServedSkillSubpath from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import * as skillsCatalogSkillCostSubpath from '@inkeep/openknowledge-core/skills-catalog/skill-cost';
import * as skillsCatalogSourceFieldsSubpath from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import * as slidesPreviewSubpath from '@inkeep/openknowledge-core/slides-preview';
import * as storedBrainKeysSubpath from '@inkeep/openknowledge-core/stored-brain-keys';
import * as syncToneSubpath from '@inkeep/openknowledge-core/sync-tone';
import * as terminalLayoutSubpath from '@inkeep/openknowledge-core/terminal-layout';
import * as themeBase16Subpath from '@inkeep/openknowledge-core/theme/base16';
import * as themeCustomThemeSubpath from '@inkeep/openknowledge-core/theme/custom-theme';
import * as themeThemePluginsSubpath from '@inkeep/openknowledge-core/theme/theme-plugins';
import * as typesAwarenessSubpath from '@inkeep/openknowledge-core/types/awareness';
import * as typesIdentitySubpath from '@inkeep/openknowledge-core/types/identity';
import * as typesPrincipalSubpath from '@inkeep/openknowledge-core/types/principal';
import * as typesTimelineSubpath from '@inkeep/openknowledge-core/types/timeline';
import * as uninstallBridgeSubpath from '@inkeep/openknowledge-core/uninstall-bridge';
import * as unsafeNameCharactersSubpath from '@inkeep/openknowledge-core/unsafe-name-characters';
import * as userAgentSubpath from '@inkeep/openknowledge-core/user-agent';
import * as utilAtomicYamlWriteSubpath from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import * as utilCauseCodeSubpath from '@inkeep/openknowledge-core/util/cause-code';
import * as utilPathSubpath from '@inkeep/openknowledge-core/util/doc-name';
import * as utilEscapeRegexpSubpath from '@inkeep/openknowledge-core/util/escape-regexp';
import * as utilWindowsProgramLookupSubpath from '@inkeep/openknowledge-core/util/windows-program-lookup';
import * as utilsAssetHrefSubpath from '@inkeep/openknowledge-core/utils/asset-href';
import * as utilsBrainFileAddressSubpath from '@inkeep/openknowledge-core/utils/brain-file-address';
import * as utilsChunkedInsertSubpath from '@inkeep/openknowledge-core/utils/chunked-insert';
import * as utilsCodeFenceTrackerSubpath from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import * as utilsEmbedUrlRewriteSubpath from '@inkeep/openknowledge-core/utils/embed-url-rewrite';
import * as utilsExtensionSubpath from '@inkeep/openknowledge-core/utils/extension';
import * as utilsFileSizeSubpath from '@inkeep/openknowledge-core/utils/file-size';
import * as utilsGithubStarsSubpath from '@inkeep/openknowledge-core/utils/github-stars';
import * as utilsGraphemeClipSubpath from '@inkeep/openknowledge-core/utils/grapheme-clip';
import * as utilsHeadingScanSubpath from '@inkeep/openknowledge-core/utils/heading-scan';
import * as utilsIdentitySubpath from '@inkeep/openknowledge-core/utils/identity';
import * as utilsLinkTargetsSubpath from '@inkeep/openknowledge-core/utils/link-targets';
import * as utilsLocalIsoDateSubpath from '@inkeep/openknowledge-core/utils/local-iso-date';
import * as utilsLoomEmbedSubpath from '@inkeep/openknowledge-core/utils/loom-embed';
import * as utilsPdfAnchorSubpath from '@inkeep/openknowledge-core/utils/pdf-anchor';
import * as utilsRandomUuidSubpath from '@inkeep/openknowledge-core/utils/random-uuid';
import * as utilsRelativeTimeSubpath from '@inkeep/openknowledge-core/utils/relative-time';
import * as utilsResolveInternalHrefSubpath from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import * as utilsSanitizeFolderNameSubpath from '@inkeep/openknowledge-core/utils/sanitize-folder-name';
import * as utilsSlugSubpath from '@inkeep/openknowledge-core/utils/slug';
import * as utilsTargetIdentitySubpath from '@inkeep/openknowledge-core/utils/target-identity';
import * as utilsTargetNamespaceSubpath from '@inkeep/openknowledge-core/utils/target-namespace';
import * as utilsVimeoEmbedSubpath from '@inkeep/openknowledge-core/utils/vimeo-embed';
import * as utilsWikiLinkResolveSubpath from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import * as utilsYoutubeEmbedSubpath from '@inkeep/openknowledge-core/utils/youtube-embed';
import { describe, expect, test } from 'vitest';
import { isAssetSubpath } from '../../scripts/verify-exports-targets.mjs';

const PRE_EXISTING_KEYS = [
  '.',
  './shadow-repo-layout',
  './git-repository',
  './server',
  './keepalive',
  './helper-bundle',
  './skills-catalog',
  './acp/thread-protocol',
  './acp/agent-posture',
  './acp/permissive-mode',
  './acp/new-chat-settings',
  './acp/codex-legacy-notice',
  './acp/tool-call-input',
  './desktop-bridge',
  './cloud-auth',
  './cloud-token-client',
  './collaboration-liveness',
  './uploads',
  './asset-constants',
  './asset-type',
  './asset-type-eager',
  './cloud-constants',
  './launcher-shell',
  './public-api-alias',
  './config-api',
  './user-settings-api',
  './public-api',
  './public-api-openapi',
  './public-api-values',
  './public-api/contract-client',
  './local-api',
  './local-api-openapi',
  './comments-api',
  './rename-links',
];

const MODULE_SUBPATHS: Record<string, object> = {
  './account-name': accountNameSubpath,
  './resource-ids': resourceIdsSubpath,
  './desktop-build': desktopBuildSubpath,
  './doc-route': docRouteSubpath,
  './document-path': documentPathSubpath,
  './notifications-api': notificationsApiSubpath,
  './slides-preview': slidesPreviewSubpath,
  './sync-tone': syncToneSubpath,
  './stored-brain-keys': storedBrainKeysSubpath,
  './cloud-account-deletion': cloudAccountDeletionSubpath,
  './cloud-desktop-link': cloudDesktopLinkSubpath,
  './cloud-brain-url': cloudBrainUrlSubpath,
  './browser-trace': browserTraceSubpath,
  './cloud-page-route': cloudPageRouteSubpath,
  './case-fold': caseFoldSubpath,
  './cloud-request-headers': cloudRequestHeadersSubpath,
  './collaboration-reconnect': collaborationReconnectSubpath,
  './comments/anchor-search': commentsAnchorSearchSubpath,
  './constants/asset-links': constantsAssetLinksSubpath,
  './constants/openknowledge-dir': constantsOpenknowledgeDirSubpath,
  './extensions/comment-thread-mark': extensionsCommentThreadMarkSubpath,
  './extensions/user-mention': extensionsUserMentionSubpath,
  './html-to-markdown': htmlToMarkdownSubpath,
  './markdown/entity-ref-guard': markdownEntityRefGuardSubpath,
  './markdown/parser-reservations': markdownParserReservationsSubpath,
  './names': namesSubpath,
  './namespace/order': namespaceOrderSubpath,
  './page-title': pageTitleSubpath,
  './brain-discovery': brainDiscoverySubpath,
  './brain-reads': brainReadsSubpath,
  './settings': settingsSubpath,
  './brain-tool-schemas': brainToolSchemasSubpath,
  './protocol-version': protocolVersionSubpath,
  './skills-catalog/builtin-skill': skillsCatalogBuiltinSkillSubpath,
  './skills-catalog/companion-bytes': skillsCatalogCompanionBytesSubpath,
  './skills-catalog/served-skill': skillsCatalogServedSkillSubpath,
  './theme/custom-theme': themeCustomThemeSubpath,
  './agent-registry': agentRegistrySubpath,
  './asset-naming': assetNamingSubpath,
  './bridge': bridgeSubpath,
  './bridge/apply-diff': bridgeApplyDiffSubpath,
  './bridge/compose': bridgeComposeSubpath,
  './bridge/doc-boundary-space': bridgeDocBoundarySpaceSubpath,
  './bridge/hash-util': bridgeHashUtilSubpath,
  './bug-report-consent': bugReportConsentSubpath,
  './bug-report-recorder': bugReportRecorderSubpath,
  './bug-report-sidecar/note-content': bugReportSidecarNoteContentSubpath,
  './public-api/action-refusal': publicApiActionRefusalSubpath,
  './public-api/authz-permissions': publicApiAuthzPermissionsSubpath,
  './public-api/answer': publicApiAnswerSubpath,
  './public-api/request-id': publicApiRequestIdSubpath,
  './public-api/session-headers': publicApiSessionHeadersSubpath,
  './public-api/brain-action-denied': publicApiBrainActionDeniedSubpath,
  './public-api/brain-authorization-refusal': publicApiBrainAuthorizationRefusalSubpath,
  './public-api/search-refused': publicApiSearchRefusedSubpath,
  './public-api/brain-routes': publicApiRoutesSubpath,
  './public-api/file-entry': publicApiFileEntrySubpath,
  './public-api/file-transfer-routes': publicApiFileTransferRoutesSubpath,
  './public-api/guard-refusals': publicApiGuardRefusalsSubpath,
  './public-api/error-answer': publicApiErrorAnswerSubpath,
  './public-api/import-records': publicApiImportRecordsSubpath,
  './public-api/errors/causes': publicApiErrorCausesSubpath,
  './public-api/errors/names': publicApiErrorNamesSubpath,
  './public-api/warning-codes': publicApiWarningCodesSubpath,
  './public-api/document-access': publicApiDocumentAccessSubpath,
  './public-api/document-permissions': publicApiDocumentPermissionsSubpath,
  './public-api/brain-permissions': publicApiPermissionsSubpath,
  './public-api/workspace-entitlement-state': publicApiWorkspaceEntitlementStateSubpath,
  './public-api/capabilities': publicApiCapabilitiesSubpath,
  './public-api/schemas': publicApiSchemasSubpath,
  './publish-card': publishCardSubpath,
  './recording-input-log': recordingInputLogSubpath,
  './recording-performance': recordingPerformanceSubpath,
  './client-version': clientVersionSubpath,
  './commands/command-identity': commandsCommandIdentitySubpath,
  './comments/leaf-text': commentsLeafTextSubpath,
  './comments/passage-match': commentsPassageMatchSubpath,
  './comments/thread-mark-bridge': commentsThreadMarkBridgeSubpath,
  './constants/activity': constantsActivitySubpath,
  './constants/cc1': constantsCc1Subpath,
  './constants/chrome': constantsChromeSubpath,
  './constants/cloud-skill-roots': constantsCloudSkillRootsSubpath,
  './constants/code-languages': constantsCodeLanguagesSubpath,
  './constants/create-new-banner': constantsCreateNewBannerSubpath,
  './constants/create-new-brain-reason': constantsCreateNewBrainReasonSubpath,
  './constants/desktop-notification-text': constantsDesktopNotificationTextSubpath,
  './constants/doc-extensions': constantsDocExtensionsSubpath,
  './constants/doc-lifecycle': constantsDocLifecycleSubpath,
  './constants/document-open': constantsDocumentOpenSubpath,
  './constants/editors': constantsEditorsSubpath,
  './constants/embedded-host': constantsEmbeddedHostSubpath,
  './constants/graph': constantsGraphSubpath,
  './constants/manual-update-check': constantsManualUpdateCheckSubpath,
  './constants/mcp': constantsMcpSubpath,
  './constants/mcp-launcher': constantsMcpLauncherSubpath,
  './constants/menu-labels': constantsMenuLabelsSubpath,
  './constants/native-menu-labels': constantsNativeMenuLabelsSubpath,
  './constants/preview-embed-starters': constantsPreviewEmbedStartersSubpath,
  './constants/preview-theme-tokens': constantsPreviewThemeTokensSubpath,
  './constants/product': constantsProductSubpath,
  './constants/saved-theme-suffix-text': constantsSavedThemeSuffixTextSubpath,
  './constants/skills': constantsSkillsSubpath,
  './constants/uninstall-feedback': constantsUninstallFeedbackSubpath,
  './constants/upload': constantsUploadSubpath,
  './custom-components': customComponentsSubpath,
  './document-save-notices': documentSaveNoticesSubpath,
  './extensions/code-block-fidelity': extensionsCodeBlockFidelitySubpath,
  './extensions/footnote-reference': extensionsFootnoteReferenceSubpath,
  './extensions/frontmatter': extensionsFrontmatterSubpath,
  './extensions/image-reference-fidelity': extensionsImageReferenceFidelitySubpath,
  './extensions/image-src-fidelity': extensionsImageSrcFidelitySubpath,
  './extensions/jsx-component': extensionsJsxComponentSubpath,
  './extensions/jsx-inline': extensionsJsxInlineSubpath,
  './extensions/link-fidelity': extensionsLinkFidelitySubpath,
  './extensions/math-inline': extensionsMathInlineSubpath,
  './extensions/raw-mdx-fallback': extensionsRawMdxFallbackSubpath,
  './extensions/shared': extensionsSharedSubpath,
  './extensions/tag': extensionsTagSubpath,
  './extensions/wiki-link': extensionsWikiLinkSubpath,
  './extensions/wiki-link-embed': extensionsWikiLinkEmbedSubpath,
  './frontmatter-diff': frontmatterDiffSubpath,
  './frontmatter/errors': frontmatterErrorsSubpath,
  './frontmatter/schema': frontmatterSchemaSubpath,
  './frontmatter/record': frontmatterRecordSubpath,
  './frontmatter/tags': frontmatterTagsSubpath,
  './handoff': handoffSubpath,
  './i18n/browser-locale-provider': i18nBrowserLocaleProviderSubpath,
  './i18n/direction': i18nDirectionSubpath,
  './i18n/locales': i18nLocalesSubpath,
  './i18n/resolve-locale': i18nResolveLocaleSubpath,
  './logger-types': loggerTypesSubpath,
  './logging/renderer-log': loggingRendererLogSubpath,
  './logging/secret-scrub': loggingSecretScrubSubpath,
  './markdown': markdownSubpath,
  './markdown/code-fence': markdownCodeFenceSubpath,
  './markdown/html-to-mdast': markdownHtmlToMdastSubpath,
  './markdown/inline-link': markdownInlineLinkSubpath,
  './markdown/mdast-to-html': markdownMdastToHtmlSubpath,
  './markdown/non-rendering-contexts': markdownNonRenderingContextsSubpath,
  './markdown/plain-text': markdownPlainTextSubpath,
  './markdown/raw-html': markdownRawHtmlSubpath,
  './markdown/reference-label': markdownReferenceLabelSubpath,
  './markdown/representation-attributes': markdownRepresentationAttributesSubpath,
  './markdown/resolve-image-url': markdownResolveImageUrlSubpath,
  './markdown/safe-url': markdownSafeUrlSubpath,
  './markdown/strip-trailing-edge': markdownStripTrailingEdgeSubpath,
  './markdown/tag-promotion': markdownTagPromotionSubpath,
  './metrics/parse-health': metricsParseHealthSubpath,
  './registry': registrySubpath,
  './registry/types': registryTypesSubpath,
  './route-admit': routeAdmitSubpath,
  './schemas/api': schemasApiSubpath,
  './schemas/cc1': schemasCc1Subpath,
  './schemas/custom-components': schemasCustomComponentsSubpath,
  './search/brain-search': searchBrainSearchSubpath,
  './link-resolution': linkResolutionSubpath,
  './secret-paths': secretPathsSubpath,
  './shell-bridge': shellBridgeSubpath,
  './skill-targets/schema': skillTargetsSchemaSubpath,
  './skills-catalog/schema': skillsCatalogSchemaSubpath,
  './skills-catalog/scope': skillsCatalogScopeSubpath,
  './skills-catalog/skill-cost': skillsCatalogSkillCostSubpath,
  './skills-catalog/source-fields': skillsCatalogSourceFieldsSubpath,
  './skills-catalog/acquire/source-spec': skillsCatalogSourceSpecSubpath,
  './terminal-layout': terminalLayoutSubpath,
  './machine-transition-log': machineTransitionLogSubpath,
  './theme/base16': themeBase16Subpath,
  './theme/theme-plugins': themeThemePluginsSubpath,
  './types/awareness': typesAwarenessSubpath,
  './types/identity': typesIdentitySubpath,
  './types/principal': typesPrincipalSubpath,
  './types/timeline': typesTimelineSubpath,
  './uninstall-bridge': uninstallBridgeSubpath,
  './unsafe-name-characters': unsafeNameCharactersSubpath,
  './user-agent': userAgentSubpath,
  './util/cause-code': utilCauseCodeSubpath,
  './util/doc-name': utilPathSubpath,
  './util/escape-regexp': utilEscapeRegexpSubpath,
  './utils/asset-href': utilsAssetHrefSubpath,
  './utils/chunked-insert': utilsChunkedInsertSubpath,
  './utils/code-fence-tracker': utilsCodeFenceTrackerSubpath,
  './utils/embed-url-rewrite': utilsEmbedUrlRewriteSubpath,
  './utils/extension': utilsExtensionSubpath,
  './utils/file-size': utilsFileSizeSubpath,
  './utils/github-stars': utilsGithubStarsSubpath,
  './utils/grapheme-clip': utilsGraphemeClipSubpath,
  './utils/heading-scan': utilsHeadingScanSubpath,
  './utils/identity': utilsIdentitySubpath,
  './utils/link-targets': utilsLinkTargetsSubpath,
  './utils/local-iso-date': utilsLocalIsoDateSubpath,
  './utils/loom-embed': utilsLoomEmbedSubpath,
  './utils/pdf-anchor': utilsPdfAnchorSubpath,
  './utils/brain-file-address': utilsBrainFileAddressSubpath,
  './utils/random-uuid': utilsRandomUuidSubpath,
  './utils/relative-time': utilsRelativeTimeSubpath,
  './utils/resolve-internal-href': utilsResolveInternalHrefSubpath,
  './utils/sanitize-folder-name': utilsSanitizeFolderNameSubpath,
  './utils/slug': utilsSlugSubpath,
  './utils/target-identity': utilsTargetIdentitySubpath,
  './utils/target-namespace': utilsTargetNamespaceSubpath,
  './utils/vimeo-embed': utilsVimeoEmbedSubpath,
  './utils/wiki-link-resolve': utilsWikiLinkResolveSubpath,
  './utils/youtube-embed': utilsYoutubeEmbedSubpath,
};

const SERVER_MODULE_SUBPATHS: Record<string, object> = {
  './background-host/control/folder-sync': backgroundHostControlFolderSyncSubpath,
  './background-host/control/local-brain-create': backgroundHostControlLocalBrainCreateSubpath,
  './constants/openknowledge-user-home': constantsOpenknowledgeUserHomeSubpath,
  './process-identity': processIdentitySubpath,
  './skills-catalog/bundle-hash': skillsCatalogBundleHashSubpath,
  './util/atomic-yaml-write': utilAtomicYamlWriteSubpath,
  './util/windows-program-lookup': utilWindowsProgramLookupSubpath,
};

const CONDITION_ORDER = ['@inkeep/source', 'development', 'types', 'default'];

const packageJson: { exports: Record<string, Record<string, string>> } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

const MODULE_SUBPATH_KEYS = Object.keys({ ...MODULE_SUBPATHS, ...SERVER_MODULE_SUBPATHS });

const rootBindings = new Map(Object.entries(root));
const publicApiBindings = new Map(Object.entries(publicApi));
const serverBindings = new Map(Object.entries(serverBarrel));

describe('per-module core subpaths', () => {
  test('every export key beside the pre-existing entries is imported by this contract', () => {
    const declared = Object.keys(packageJson.exports).filter(
      (key) => !PRE_EXISTING_KEYS.includes(key) && !isAssetSubpath(key),
    );
    expect(MODULE_SUBPATH_KEYS.toSorted()).toEqual(declared.toSorted());
  });

  test.each(MODULE_SUBPATH_KEYS)(
    '%s points its conditions at the module its name implies',
    (key) => {
      const conditions = packageJson.exports[key];
      const modulePath = key.slice(2);
      const flatName = modulePath.replaceAll('/', '-');
      expect(Object.keys(conditions ?? {})).toEqual(CONDITION_ORDER);
      expect([`./src/${modulePath}.ts`, `./src/${modulePath}/index.ts`]).toContain(
        conditions?.['@inkeep/source'],
      );
      expect(conditions?.development).toBe(conditions?.['@inkeep/source']);
      expect(conditions?.types).toBe(`./dist/${flatName}.d.mts`);
      expect(conditions?.default).toBe(`./dist/${flatName}.mjs`);
    },
  );

  test.each(Object.entries(MODULE_SUBPATHS))(
    '%s serves the same runtime bindings as its public barrel',
    (key, namespace) => {
      const barrelBindings = [
        './public-api/action-refusal',
        './public-api/authz-permissions',
        './public-api/answer',
        './public-api/request-id',
        './public-api/session-headers',
        './public-api/brain-action-denied',
        './public-api/brain-authorization-refusal',
        './public-api/document-access',
        './public-api/file-entry',
        './public-api/file-transfer-routes',
        './public-api/guard-refusals',
        './public-api/error-answer',
        './public-api/import-records',
        './public-api/errors/causes',
        './public-api/errors/names',
        './public-api/warning-codes',
        './public-api/document-permissions',
        './public-api/search-refused',
        './public-api/workspace-entitlement-state',
        './public-api/capabilities',
      ].includes(key)
        ? publicApiBindings
        : rootBindings;
      const bindings = Object.entries(namespace);
      const shared = bindings.filter(([name]) => barrelBindings.has(name));
      const divergent = shared
        .filter(([name, value]) => value !== barrelBindings.get(name))
        .map(([name]) => name);
      expect(divergent).toEqual([]);
      if (bindings.length > 0) expect(shared.length).toBeGreaterThan(0);
    },
  );

  test.each(Object.entries(SERVER_MODULE_SUBPATHS))(
    '%s serves the same runtime bindings as the ./server barrel',
    (_key, namespace) => {
      const shared = Object.entries(namespace).filter(([name]) => serverBindings.has(name));
      const divergent = shared
        .filter(([name, value]) => value !== serverBindings.get(name))
        .map(([name]) => name);
      expect(divergent).toEqual([]);
      expect(shared.length).toBeGreaterThan(0);
    },
  );
});
