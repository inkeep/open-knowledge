export function harnessScenarioTitles(platform: NodeJS.Platform): readonly string[] {
  return [
    'real command round-trip at project root',
    'strips desktop env markers from the shell',
    ...(platform === 'win32' ? ['PowerShell executes a structured launch command'] : []),
    'host survives a PTY death and respawns',
    'bad shell surfaces as a spawn failure',
  ];
}

export const CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES = [
  'a chosen Git Bash runs a structured launch command and stays interactive',
  'a chosen Git Bash hands a native program its exact arguments and launch env',
  'a chosen Command Prompt runs a structured launch command found on PATH, not one in its folder',
  'a chosen shell that is not found opens the automatic shell and says so',
  'a chosen Git Bash starts a program that is on PATH only as a .cmd',
  'a chosen Command Prompt hands a program in a folder with a space its exact quoted arguments, with and without a launch env',
  'a chosen Windows PowerShell starts a program whose .cmd has a .ps1 beside it under the Restricted script policy',
  'a chosen Windows PowerShell runs a .cmd that starts a program found on PATH, not one in its folder',
  'a chosen Command Prompt starts a .cmd program in a folder with a space with its exact arguments',
  'a chosen Windows PowerShell starts a .cmd program in a folder with a space with its exact arguments',
  'a chosen PowerShell 7 starts a .cmd program in a folder with a space with its exact arguments',
  'a chosen Git Bash starts a .cmd program in a folder with a space with its exact arguments',
  'a chosen Windows PowerShell starts a .cmd program in a folder with a space by its name on PATH with its exact arguments',
] as const;
