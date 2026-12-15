import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { destructiveActionVariant } from './rules/destructive-action-variant.mjs';
import { microcopyEllipsis } from './rules/microcopy-ellipsis.mjs';
import { microcopyLength } from './rules/microcopy-length.mjs';
import { noAdjacentPrimaryButtons } from './rules/no-adjacent-primary-buttons.mjs';
import { noAppCoreBarrelImport } from './rules/no-app-core-barrel-import.mjs';
import { noBareTextBesideConditional } from './rules/no-bare-text-beside-conditional.mjs';
import { noBlockingErrorBox } from './rules/no-blocking-error-box.mjs';
import { noConfigDirLiteral } from './rules/no-config-dir-literal.mjs';
import { noDirectCapabilityRead } from './rules/no-direct-capability-read.mjs';
import { noDoclogBypass } from './rules/no-doclog-bypass.mjs';
import { noDocumentNameGuess } from './rules/no-document-name-guess.mjs';
import { noEmptyJsxExpression } from './rules/no-empty-jsx-expression.ts';
import { noFixedPaletteColor } from './rules/no-fixed-palette-color.mjs';
import { noHandKeptOperationList } from './rules/no-hand-kept-operation-list.mjs';
import { noHandRolledSpinner } from './rules/no-hand-rolled-spinner.mjs';
import { noHandRolledTestFileSuffix } from './rules/no-hand-rolled-test-file-suffix.mjs';
import { noHandWrittenApiPath } from './rules/no-hand-written-api-path.mjs';
import { noHandlerPermissionRefusal } from './rules/no-handler-permission-refusal.mjs';
import { noInlineSettingsTextInput } from './rules/no-inline-settings-text-input.mjs';
import { noNativeRendererDialog } from './rules/no-native-renderer-dialog.mjs';
import { noNestedCard } from './rules/no-nested-card.mjs';
import { noPersonalSettingsStartupReaderImport } from './rules/no-personal-settings-startup-reader-import.mjs';
import { noPersonalSettingsStoreImport } from './rules/no-personal-settings-store-import.mjs';
import { noPhysicalDirectionUtility } from './rules/no-physical-direction-utility.mjs';
import { noRawBrowserStorage } from './rules/no-raw-browser-storage.mjs';
import { noRawErrorToast } from './rules/no-raw-error-toast.mjs';
import { noRawHtmlInteractiveElement } from './rules/no-raw-html-interactive-element.mjs';
import { noRawRouteHashAccess } from './rules/no-raw-route-hash-access.mjs';
import { noRawRouteHashConstruction } from './rules/no-raw-route-hash-construction.mjs';
import { noRawTimeParse } from './rules/no-raw-time-parse.mjs';
import { noRawUuidValidator } from './rules/no-raw-uuid-validator.mjs';
import { noRedundantJsxElementBraces } from './rules/no-redundant-jsx-element-braces.ts';
import { noRuntimeProfileCapabilityProxy } from './rules/no-runtime-profile-capability-proxy.mjs';
import { noSentinelSignalTarget } from './rules/no-sentinel-signal-target.mjs';
import { noSplitSuggestionDispatch } from './rules/no-split-suggestion-dispatch.mjs';
import { noThemelessPierreDiff } from './rules/no-themeless-pierre-diff.mjs';
import { noUncheckedExecutableBitWrite } from './rules/no-unchecked-executable-bit-write.mjs';
import { noUncheckedPageListDouble } from './rules/no-unchecked-page-list-double.mjs';
import { noUnconvertedGitPathspec } from './rules/no-unconverted-git-pathspec.mjs';
import { noUnwrappedUserFacingString } from './rules/no-unwrapped-user-facing-string.mjs';
import { noWorkspaceRoleParse } from './rules/no-workspace-role-parse.mjs';
import { pathConditionalMapDrivenOrigin } from './rules/path-conditional-map-driven-origin.mjs';
import { playwrightPreferToHaveCount } from './rules/playwright-prefer-to-have-count.mjs';
import { primarySiblingVariant } from './rules/primary-sibling-variant.mjs';
import { requireLazyWithPreload } from './rules/require-lazy-with-preload.mjs';
import { requireReducedMotionGuard } from './rules/require-reduced-motion-guard.ts';
import { requireUtf8MultipartParser } from './rules/require-utf8-multipart-parser.mjs';
import { requireWindowshideOnSpawn } from './rules/require-windowshide-on-spawn.mjs';
import { settingsNavButton } from './rules/settings-nav-button.ts';
import { scoped } from './scope.mjs';

export const PLUGIN_NAME = 'ok';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const declared = {
  'destructive-action-variant': destructiveActionVariant,
  'microcopy-ellipsis': microcopyEllipsis,
  'microcopy-length': microcopyLength,
  'no-adjacent-primary-buttons': noAdjacentPrimaryButtons,
  'no-app-core-barrel-import': noAppCoreBarrelImport,
  'no-bare-text-beside-conditional': noBareTextBesideConditional,
  'no-blocking-error-box': noBlockingErrorBox,
  'no-config-dir-literal': noConfigDirLiteral,
  'no-doclog-bypass': noDoclogBypass,
  'no-document-name-guess': noDocumentNameGuess,
  'no-empty-jsx-expression': noEmptyJsxExpression,
  'no-fixed-palette-color': noFixedPaletteColor,
  'no-hand-kept-operation-list': noHandKeptOperationList,
  'no-handler-permission-refusal': noHandlerPermissionRefusal,
  'no-hand-rolled-test-file-suffix': noHandRolledTestFileSuffix,
  'no-hand-rolled-spinner': noHandRolledSpinner,
  'no-hand-written-api-path': noHandWrittenApiPath,
  'no-inline-settings-text-input': noInlineSettingsTextInput,
  'no-native-renderer-dialog': noNativeRendererDialog,
  'no-nested-card': noNestedCard,
  'no-personal-settings-startup-reader-import': noPersonalSettingsStartupReaderImport,
  'no-personal-settings-store-import': noPersonalSettingsStoreImport,
  'no-physical-direction-utility': noPhysicalDirectionUtility,
  'no-raw-browser-storage': noRawBrowserStorage,
  'no-raw-error-toast': noRawErrorToast,
  'no-raw-html-interactive-element': noRawHtmlInteractiveElement,
  'no-raw-route-hash-access': noRawRouteHashAccess,
  'no-raw-route-hash-construction': noRawRouteHashConstruction,
  'no-raw-time-parse': noRawTimeParse,
  'no-raw-uuid-validator': noRawUuidValidator,
  'no-redundant-jsx-element-braces': noRedundantJsxElementBraces,
  'no-runtime-profile-capability-proxy': noRuntimeProfileCapabilityProxy,
  'no-sentinel-signal-target': noSentinelSignalTarget,
  'no-split-suggestion-dispatch': noSplitSuggestionDispatch,
  'no-themeless-pierre-diff': noThemelessPierreDiff,
  'no-unchecked-executable-bit-write': noUncheckedExecutableBitWrite,
  'no-unchecked-page-list-double': noUncheckedPageListDouble,
  'no-unconverted-git-pathspec': noUnconvertedGitPathspec,
  'no-unwrapped-user-facing-string': noUnwrappedUserFacingString,
  'no-workspace-role-parse': noWorkspaceRoleParse,
  'no-direct-capability-read': noDirectCapabilityRead,
  'path-conditional-map-driven-origin': pathConditionalMapDrivenOrigin,
  'playwright-prefer-to-have-count': playwrightPreferToHaveCount,
  'primary-sibling-variant': primarySiblingVariant,
  'require-lazy-with-preload': requireLazyWithPreload,
  'require-reduced-motion-guard': requireReducedMotionGuard,
  'require-utf8-multipart-parser': requireUtf8MultipartParser,
  'require-windowshide-on-spawn': requireWindowshideOnSpawn,
  'settings-nav-button': settingsNavButton,
};

export const rules = Object.fromEntries(
  Object.entries(declared).map(([name, rule]) => [name, scoped(name, rule, REPO_ROOT)]),
);

export default {
  meta: { name: PLUGIN_NAME },
  rules,
};
