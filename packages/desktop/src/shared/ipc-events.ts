import type { OkBugReportCrashDetectedEvent } from '@inkeep/openknowledge-core';
import type {
  BackgroundHostStatus,
  CloudAssetStatusEvent,
  CloudCloseBlocked,
  CloudFolderBranchRequest,
  OkDeepLinkPayload,
  OkMcpWiringShowPayload,
  OkNoteWindowMainAction,
  OkOnboardingToastPayload,
  OkUpdateDownloadProgressInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  BrainOpenEvent,
  LocalEndpointRead,
  WindowTargetDelivery,
} from '@inkeep/openknowledge-core/shell-bridge';
import type {
  CloudFolderStateEvent,
  OkMenuActionDispatch,
  OkPtyData,
  OkPtyExit,
  OkPtyNotice,
  OkServerRestartedInfo,
  OkUpdateRelaunchFailedInfo,
} from './bridge-contract.ts';

export interface EventChannels {
  'ok:spellcheck:problem': { payload: string };
  'ok:spellcheck:changed': { payload: undefined };
  'ok:menu-action': { payload: OkMenuActionDispatch };
  'ok:note-window:main-action': { payload: OkNoteWindowMainAction };
  'ok:update:downloaded': { payload: { version: string | null } };
  'ok:update:relaunching': { payload: { version: string } };
  'ok:update:fetching-latest': { payload: { version: string } };
  'ok:update:download-progress': { payload: OkUpdateDownloadProgressInfo };
  'ok:update:relaunch-failed': { payload: OkUpdateRelaunchFailedInfo };
  'ok:update:whats-new': { payload: { version: string; releaseUrl: string } };
  'ok:update:whats-new-dismissed': { payload: { version: string } };
  'ok:update:stuck-hint': { payload: { downloadUrl: string } };
  'ok:update:manual-check': { payload: { phase: 'started' | 'settled' } };
  'ok:deep-link': { payload: OkDeepLinkPayload };
  'ok:mcp-wiring:show': { payload: OkMcpWiringShowPayload };
  'ok:onboarding:toast': {
    payload: OkOnboardingToastPayload;
  };

  'ok:sidebar:expand-all': { payload: undefined };
  'ok:sidebar:collapse-all': { payload: undefined };

  'ok:cloud:folder-state': { payload: CloudFolderStateEvent };
  'ok:cloud:folder-branch-request': { payload: CloudFolderBranchRequest };
  'ok:cloud:asset-status': { payload: CloudAssetStatusEvent };
  'ok:cloud:local-files-changed': { payload: undefined };
  'ok:cloud:background-host-status': { payload: BackgroundHostStatus };
  'ok:cloud:close-blocked': { payload: CloudCloseBlocked };

  'ok:server-restarted': { payload: OkServerRestartedInfo };

  'ok:pty:data': { payload: OkPtyData };
  'ok:pty:exit': { payload: OkPtyExit };
  'ok:pty:notice': { payload: OkPtyNotice };
  'ok:accessibility:changed': { payload: { screenReaderActive: boolean } };
  'ok:bug-report:crash-detected': { payload: OkBugReportCrashDetectedEvent };

  'ok:local-brains:open-event': { payload: BrainOpenEvent };
  'ok:shell-window:local-endpoint': { payload: LocalEndpointRead };
  'ok:shell-window:native-fullscreen': { payload: boolean };
  'ok:landing:target': { payload: WindowTargetDelivery };
}
