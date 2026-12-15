import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { t } from '@lingui/core/macro';

export function windowsTerminalShellName(shell: WindowsTerminalShell): string {
  switch (shell) {
    case 'pwsh':
      return 'PowerShell 7';
    case 'windows_powershell':
      return 'Windows PowerShell';
    case 'cmd':
      return t`Command Prompt`;
    case 'git_bash':
      return 'Git Bash';
  }
}
