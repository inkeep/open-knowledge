import { join } from 'node:path';
import { isTerminalPlatform } from '../../../src/shared/terminal-platform.ts';

export const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

export const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(['darwin', 'win32', 'linux']);

export const PLATFORM_SUPPORTED = SUPPORTED_PLATFORMS.has(process.platform);

export const PLATFORM_SKIP_REASON = `Smoke harness does not support platform "${process.platform}".`;

export const PTY_PLATFORM_SUPPORTED = isTerminalPlatform(process.platform);

export const PTY_PLATFORM_SKIP_REASON = `Desktop terminal does not support platform "${process.platform}".`;

export function homeEnv(tmpHome: string): Record<string, string> {
  if (process.platform !== 'win32') return { HOME: tmpHome };
  return { HOME: tmpHome, USERPROFILE: tmpHome };
}

export function userDataDirFor(tmpHome: string): string {
  return join(tmpHome, 'electron-userdata');
}

export const SPEC_PLATFORM_GATES = {
  'app-page-boundaries.e2e.ts': [],
  'chat-attachments.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'composer-settings-label.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'agent-commands-per-brain.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'agent-patch-divergence-probe.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'background-throttle.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'cloud-duplicate-desktop.e2e.ts': [],
  'cold-single-file-launch.e2e.ts': ['!DARWIN', '!DARWIN'],
  'converged-host.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'create-new-project.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'csh-login-environment.e2e.ts': ['WINDOWS'],
  'deep-link.e2e.ts': ['!DARWIN'],
  'external-link.e2e.ts': [],
  'fixture-exit-request.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-agents-panel-reload.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-chat-outside-markdown-link.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'home-composer-attach.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-terminal.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS', 'WINDOWS'],
  'last-window.e2e.ts': ['!PLATFORM_SUPPORTED', '!DARWIN', 'DARWIN', 'WINDOWS'],
  'liveness-watchdog.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'local-brain-write-admission.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'local-endpoint-certificate-pin.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-images.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-link-clicks.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-window-lifecycle.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'mcp-wiring.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'note-window.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'open-file-left-out-by-brain.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'open-folder-refusals.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'qa-create-new-extended.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'registered-protocol-handler.e2e.ts': ['!DARWIN'],
  'rename-divergence-probe.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'report-bug.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'restore-missing-project-database.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'saved-theme-paint.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'settings-delivery.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'sidebar-create-rename-editable.e2e.ts': [],
  'sidebar-namespace-reads.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'skill-bundle-asar.e2e.ts': [],
  'skill-scope-roundtrip.e2e.ts': [],
  'slidev-render-readiness.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'spellcheck-persistence.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'spellcheck-presentation.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'spellcheck-settings.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'terminal-dock-state.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-dock.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-launch-argv.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS'],
  'terminal-links.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-movement.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-process-restart.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-tabs.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', '!WINDOWS'],
  'terminal-window.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS && !windowsInteractiveSession()'],
  'theme-sync.e2e.ts': [],
  'this-mac-home.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'unpackaged-open-file.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'uninstall-ipc-bridge.e2e.ts': ['!DARWIN'],
  'uninstall-result.e2e.ts': ['!DARWIN', '!DARWIN'],
  'uninstall-notice.e2e.ts': ['!DARWIN'],
  'uninstall-picker.e2e.ts': ['!DARWIN'],
  'uninstall-survey.e2e.ts': ['!DARWIN'],
  'uninstall-window-chrome.e2e.ts': ['!DARWIN'],
  'utility-process-pre-spawn.e2e.ts': [],
  'webgl-terminal-glyphs.e2e.ts': [],
  'window-chrome.e2e.ts': ['!PLATFORM_SUPPORTED', 'DARWIN', '!PLATFORM_SUPPORTED'],
  'window-min-size.e2e.ts': ['!PLATFORM_SUPPORTED'],
} as const satisfies Record<string, readonly string[]>;
