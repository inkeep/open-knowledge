import type {
  OkMenuDispatchCommand,
  OkMenuDispatchRequest,
  OkSettingsSection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AppLink } from './url-scheme.ts';

export interface MenuCommandLanding<Sender> {
  openSettings(sender: Sender, section?: OkSettingsSection): void;
  routeLink(link: Extract<AppLink, { kind: 'file' }>): void;
}

export interface SenderRecentFiles {
  readonly localFs: boolean;
  readonly recentFiles: readonly { readonly path: string }[];
}

export function offeredRecentFiles<File extends { readonly path: string }>(
  localFs: boolean,
  recentFiles: readonly File[],
): readonly File[] | undefined {
  return localFs ? recentFiles : undefined;
}

export function dispatchMenuCommand<Sender>(
  request: Extract<OkMenuDispatchRequest, { kind: 'command' }>,
  sender: Sender,
  landing: MenuCommandLanding<Sender> | null,
  runCommand: (command: Exclude<OkMenuDispatchCommand, 'open-settings'>, sender: Sender) => void,
  senderRecentFiles: () => SenderRecentFiles,
): void {
  switch (request.command) {
    case 'open-settings':
      landing?.openSettings(sender, request.section);
      return;
    case 'open-recent-file': {
      const { localFs, recentFiles } = senderRecentFiles();
      const offered = offeredRecentFiles(localFs, recentFiles) ?? [];
      if (offered.some((file) => file.path === request.path))
        landing?.routeLink({ kind: 'file', path: request.path });
      return;
    }
    default:
      runCommand(request.command, sender);
  }
}
