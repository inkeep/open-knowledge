import { terminalSettingsRelPath } from '../constants/terminal-settings-path.ts';
import { controlCodePointHex } from '../util/content-controls.ts';
import { PROGRAM_LOOKUP_SWITCH, SET_BY_OPEN_KNOWLEDGE } from '../util/windows-program-lookup.ts';
import type { HandoffTarget } from './types.ts';

export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function fishSingleQuote(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function quotePosixAndFishWord(s: string): string {
  if (s === '') return "''";
  return s.replace(/['\\]|[^'\\]+/g, (part) =>
    part === "'" || part === '\\' ? `\\${part}` : `'${part}'`,
  );
}

export interface TerminalLaunchCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly pathPrepend?: readonly string[];
  readonly supportFile?: {
    readonly kind: 'claude-settings';
    readonly relativePath: string;
    readonly contents: string;
  };
}

function claudeSettingsFileArgs(relativePath: string): readonly string[] {
  return ['--settings', relativePath];
}

export function launchWithoutSupportFile(launch: TerminalLaunchCommand): TerminalLaunchCommand {
  if (launch.supportFile === undefined) return launch;
  const { supportFile: _supportFile, ...rest } = launch;
  return { ...rest, args: [] };
}

const WINDOWS_SHELL_FAMILY_VOCABULARY = ['powershell', 'cmd', 'bash'] as const;

export type WindowsShellFamily = (typeof WINDOWS_SHELL_FAMILY_VOCABULARY)[number];

const POSIX_SHELL_NAMES = new Set(['ash', 'bash', 'dash', 'ksh', 'ksh93', 'mksh', 'sh', 'zsh']);

const SHELL_COMMAND_FAMILY_VOCABULARY = ['posix', 'fish', 'fallback'] as const;

export type ShellCommandFamily = (typeof SHELL_COMMAND_FAMILY_VOCABULARY)[number];

export function shellCommandFamily(shell: string): ShellCommandFamily {
  const shellName = shell.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase() ?? '';
  if (shellName === 'fish') return 'fish';
  return POSIX_SHELL_NAMES.has(shellName) ? 'posix' : 'fallback';
}

const TERMINAL_SHELL_FAMILY_VOCABULARY = [
  ...SHELL_COMMAND_FAMILY_VOCABULARY,
  ...WINDOWS_SHELL_FAMILY_VOCABULARY,
] as const;

export type TerminalShellFamily = (typeof TERMINAL_SHELL_FAMILY_VOCABULARY)[number];

export const TERMINAL_SHELL_FAMILIES: ReadonlySet<TerminalShellFamily> = new Set(
  TERMINAL_SHELL_FAMILY_VOCABULARY,
);

export function isTerminalShellFamily(value: unknown): value is TerminalShellFamily {
  return typeof value === 'string' && TERMINAL_SHELL_FAMILIES.has(value as TerminalShellFamily);
}

const POWERSHELL_SINGLE_QUOTE = /['\u2018\u2019\u201A\u201B]/g;

export function psQuoteArg(value: string): string {
  return `'${value.replace(POWERSHELL_SINGLE_QUOTE, '$&$&')}'`;
}

function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const TERMINAL_LAUNCH_ENV_SLOT_PREFIX = 'OK_TERMINAL_LAUNCH_ENV_';

interface TerminalLaunchEnvSlot {
  readonly name: string;
  readonly slot: string;
  readonly value: string;
}

export function terminalLaunchEnvSlots(
  env: Readonly<Record<string, string>> | undefined,
): TerminalLaunchEnvSlot[] {
  return Object.entries(env ?? {}).map(([name, value], index) => ({
    name,
    slot: `${TERMINAL_LAUNCH_ENV_SLOT_PREFIX}${index}`,
    value,
  }));
}

const BASH_STRUCTURED_LAUNCH_SCRIPT =
  `mapfile -d '' -t __ok_argv < <(printf '%s' "$1" | base64 -d); ` +
  `((\${#__ok_argv[@]})) || exit 1; ` +
  `mapfile -d '' -t __ok_env < <(printf '%s' "$2" | base64 -d); ` +
  `(for ((__ok_i = 0; __ok_i < \${#__ok_env[@]}; __ok_i += 2)); do __ok_slot="\${__ok_env[__ok_i + 1]}"; ` +
  `export "\${__ok_env[__ok_i]}=\${!__ok_slot}"; done; exec "\${__ok_argv[@]}"); ` +
  `for ((__ok_i = 1; __ok_i < \${#__ok_env[@]}; __ok_i += 2)); do unset "\${__ok_env[__ok_i]}"; done; ` +
  `exec "$BASH" --login -i`;

const TERMINAL_LAUNCH_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isTerminalLaunchEnvName(name: string): boolean {
  return (
    TERMINAL_LAUNCH_ENV_NAME.test(name) &&
    !name.toUpperCase().startsWith(TERMINAL_LAUNCH_ENV_SLOT_PREFIX)
  );
}

export function encodePowerShellCommand(script: string): string {
  let binary = '';
  for (let i = 0; i < script.length; i += 1) {
    const codeUnit = script.charCodeAt(i);
    binary += String.fromCharCode(codeUnit & 0xff, codeUnit >>> 8);
  }
  return btoa(binary);
}

export function resolveWindowsShellFamily(shell: string): WindowsShellFamily | null {
  const base = shell.split(/[\\/]/).at(-1)?.toLowerCase();
  if (
    base === 'pwsh' ||
    base === 'pwsh.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe'
  ) {
    return 'powershell';
  }
  if (base === 'cmd' || base === 'cmd.exe') return 'cmd';
  if (base === 'bash' || base === 'bash.exe') return 'bash';
  return null;
}

function hasCmdUnsafeCharacter(value: string): boolean {
  return Array.from(value).some((ch) => ch.charCodeAt(0) < 0x20) || /["%!&|<>^()]/u.test(value);
}

function isCmdSafeEnvValue(value: string): boolean {
  return !hasCmdUnsafeCharacter(value);
}

function isCmdSafeToken(value: string): boolean {
  return value.length > 0 && !/\s/u.test(value) && !hasCmdUnsafeCharacter(value);
}

function isCmdSafeBatchProgram(value: string): boolean {
  return (
    value.length > 0 &&
    !/[^\S ]/u.test(value) &&
    !hasCmdUnsafeCharacter(value) &&
    !(value.includes(' ') && /[@[\]]/u.test(value))
  );
}

function isBatchFile(executable: string): boolean {
  return /\.(?:cmd|bat)$/iu.test(executable);
}

export function isCmdSafeBatchLaunch(launch: TerminalLaunchCommand): boolean {
  if (!isBatchFile(launch.executable)) return true;
  return isCmdSafeBatchProgram(launch.executable) && launch.args.every(isCmdSafeToken);
}

function isCmdQuotableToken(value: string): boolean {
  return (
    !Array.from(value).some((ch) => ch.charCodeAt(0) < 0x20 && ch !== '\t') && !/["%!]/u.test(value)
  );
}

function quoteCmdToken(value: string): string {
  if (value.length > 0 && !/[\s&|<>^()]/u.test(value)) return value;
  return `"${value.replace(/\\+$/u, '$&$&')}"`;
}

function escapeForOuterCmd(value: string): string {
  return value.replace(/[\^"&|<>()]/gu, '^$&');
}

const WINDOWS_SHELL_LAUNCH_FAILURE_VOCABULARY = [
  'unsupported-shell',
  'invalid-launch',
  'unsafe-argument',
] as const;

export type WindowsShellLaunchFailureReason =
  (typeof WINDOWS_SHELL_LAUNCH_FAILURE_VOCABULARY)[number];

const WINDOWS_SHELL_LAUNCH_FAILURE_REASONS: ReadonlySet<WindowsShellLaunchFailureReason> = new Set(
  WINDOWS_SHELL_LAUNCH_FAILURE_VOCABULARY,
);

export function isWindowsShellLaunchFailureReason(
  value: unknown,
): value is WindowsShellLaunchFailureReason {
  return (
    typeof value === 'string' &&
    WINDOWS_SHELL_LAUNCH_FAILURE_REASONS.has(value as WindowsShellLaunchFailureReason)
  );
}

export class WindowsShellLaunchError extends Error {
  readonly reason: WindowsShellLaunchFailureReason;

  constructor(reason: WindowsShellLaunchFailureReason) {
    super(reason);
    this.name = 'WindowsShellLaunchError';
    this.reason = reason;
  }
}

export function composeWindowsShellLaunchArgs(
  shell: string,
  launch: TerminalLaunchCommand,
  options: { readonly receivedProgramLookup?: boolean } = {},
): string[] | string {
  const family = resolveWindowsShellFamily(shell);
  if (family === null) throw new WindowsShellLaunchError('unsupported-shell');
  if (
    launch.executable.length === 0 ||
    launch.executable.includes('\u0000') ||
    launch.args.some((arg) => arg.includes('\u0000'))
  ) {
    throw new WindowsShellLaunchError('invalid-launch');
  }
  const NUL = String.fromCharCode(0);
  const envEntries = Object.entries(launch.env ?? {});
  if (envEntries.some(([key, value]) => !isTerminalLaunchEnvName(key) || value.includes(NUL))) {
    throw new WindowsShellLaunchError('invalid-launch');
  }
  const loweredNames = new Set<string>();
  for (const [key] of envEntries) {
    const lowered = key.toLowerCase();
    if (loweredNames.has(lowered)) throw new WindowsShellLaunchError('invalid-launch');
    loweredNames.add(lowered);
  }
  const slots = terminalLaunchEnvSlots(launch.env);
  const tokens = [launch.executable, ...launch.args];
  if (!isCmdSafeBatchLaunch(launch)) {
    throw new WindowsShellLaunchError('unsafe-argument');
  }
  if (family === 'cmd' && tokens.some((token) => !isCmdQuotableToken(token))) {
    throw new WindowsShellLaunchError('unsafe-argument');
  }
  if (family === 'bash') {
    const pairs = slots.flatMap(({ name, slot }) => [name, slot]);
    const program = launch.executable.replaceAll('\\', '/');
    return [
      '--login',
      '-i',
      '-c',
      BASH_STRUCTURED_LAUNCH_SCRIPT,
      'bash',
      encodeUtf8Base64(`${[program, ...launch.args].join(NUL)}${NUL}`),
      ...(pairs.length === 0 ? [] : [encodeUtf8Base64(`${pairs.join(NUL)}${NUL}`)]),
    ];
  }
  if (family === 'cmd') {
    if (!isCmdQuotableToken(shell) || slots.some(({ value }) => !isCmdSafeEnvValue(value))) {
      throw new WindowsShellLaunchError('unsafe-argument');
    }
    const interpreter = quoteCmdToken(shell);
    const quotedTokens = tokens.map(quoteCmdToken);
    const quoted = quotedTokens.some((token, index) => token !== tokens[index]);
    const command = quotedTokens.join(' ');
    const lookup = options.receivedProgramLookup
      ? ''
      : `set "${PROGRAM_LOOKUP_SWITCH}=${SET_BY_OPEN_KNOWLEDGE}" & `;
    const assign = slots.map(({ name, slot }) => `set "${name}=!${slot}!" & `).join('');
    const clear = slots.map(({ slot }) => ` & set "${slot}="`).join('');
    const childCommand = `"${lookup}${assign}${command}"`;
    const line = `${interpreter} /d /v:on /c ${quoted ? escapeForOuterCmd(childCommand) : childCommand}${clear}`;
    return interpreter === shell ? `/K ${line}` : `/K "${line}"`;
  }
  const call = `& ${psQuoteArg(launch.executable)}${launch.args
    .map((arg) => ` ${psQuoteArg(arg)}`)
    .join('')}`;
  const command =
    isBatchFile(launch.executable) && !options.receivedProgramLookup
      ? `$__ok_lookup = $env:${PROGRAM_LOOKUP_SWITCH}; ` +
        `try { if ($null -eq $__ok_lookup) { $env:${PROGRAM_LOOKUP_SWITCH} = '${SET_BY_OPEN_KNOWLEDGE}' }; ${call} } ` +
        `finally { $env:${PROGRAM_LOOKUP_SWITCH} = $__ok_lookup; Remove-Variable __ok_lookup -ErrorAction SilentlyContinue }`
      : call;
  if (slots.length === 0) {
    return ['-NoExit', '-EncodedCommand', encodePowerShellCommand(command)];
  }
  const names = slots.map(({ name }) => psQuoteArg(name)).join(', ');
  const slotNames = slots.map(({ slot }) => psQuoteArg(slot)).join(', ');
  const script =
    `$__ok_names = @(${names}); $__ok_slots = @(${slotNames}); $__ok_prev = @{}; ` +
    'for ($__ok_i = 0; $__ok_i -lt $__ok_names.Length; $__ok_i++) { ' +
    '$__ok_prev[$__ok_names[$__ok_i]] = [Environment]::GetEnvironmentVariable($__ok_names[$__ok_i]); ' +
    "[Environment]::SetEnvironmentVariable($__ok_names[$__ok_i], [Environment]::GetEnvironmentVariable($__ok_slots[$__ok_i]), 'Process') }; " +
    `try { ${command} } finally { ` +
    'for ($__ok_i = 0; $__ok_i -lt $__ok_names.Length; $__ok_i++) { ' +
    "[Environment]::SetEnvironmentVariable($__ok_names[$__ok_i], $__ok_prev[$__ok_names[$__ok_i]], 'Process'); " +
    "[Environment]::SetEnvironmentVariable($__ok_slots[$__ok_i], $null, 'Process') }; " +
    'Remove-Variable __ok_names, __ok_slots, __ok_prev, __ok_i -ErrorAction SilentlyContinue }';
  return ['-NoExit', '-EncodedCommand', encodePowerShellCommand(script)];
}

export function quoteDroppedTerminalPath(family: TerminalShellFamily, path: string): string | null {
  if (path.length === 0 || /\p{Cc}/u.test(path)) return null;
  switch (family) {
    case 'posix':
    case 'fish':
      return quotePosixAndFishWord(path);
    case 'fallback':
      return null;
    case 'powershell':
      return psQuoteArg(path);
    case 'cmd':
      return /["%!]/u.test(path) ? null : `"${path}"`;
    case 'bash':
      return shellSingleQuote(path);
  }
}

export type TerminalCli =
  | 'claude'
  | 'codex'
  | 'copilot'
  | 'cursor'
  | 'opencode'
  | 'pi'
  | 'antigravity'
  | 'openclaw'
  | 'hermes';

export interface TerminalCliInfo {
  readonly bin: string;
  readonly displayName: string;
  readonly docsUrl: string;
  readonly handoffTarget: HandoffTarget;
  readonly subcommand?: string;
  readonly promptFlag?: string;
  readonly startupInjection?: {
    readonly submit: string;
    readonly readyMarker?: string;
    readonly settleMs: number;
    readonly capMs: number;
  };
  readonly startupDialog?: {
    readonly marker: string;
    readonly answered: string;
    readonly cliRunning: RegExp;
    readonly exited?: string;
    readonly deliverOnlyWhenRunning?: true;
  };
}

function approvedServerName(opts: BuildCliLaunchOptions): string | null {
  return opts.mcpServerName ? opts.mcpServerName : null;
}

function buildClaudeSettingsJson(opts: BuildCliLaunchOptions): string | null {
  const server = approvedServerName(opts);
  if (server === null || opts.mcpPreApprove !== true) return null;
  return JSON.stringify({ enabledMcpjsonServers: [server] });
}

const ESC = '\x1b';
const BRACKETED_PASTE_START = `${ESC}[200~`;
const BRACKETED_PASTE_END = `${ESC}[201~`;

const TERMINAL_LINE_BREAK_RE = /\r\n?/g;
const TERMINAL_UNSAFE_CONTROL_RE = new RegExp(
  '[' + '\\u0000-\\u0008' + '\\u000b-\\u001f' + '\\u007f-\\u009f' + ']',
  'g',
);
const TRAILING_LINE_BREAKS_RE = /\n*$/;

export const TERMINAL_CONTROL_LABEL_NOTICE =
  'Control characters in the text above are shown as <control-NNNN> labels; the source document holds the raw characters.';

function controlLabel(control: string): string {
  const codePoint = control.codePointAt(0) ?? 0;
  return `<control-${controlCodePointHex(codePoint)}>`;
}

export function toTerminalPromptText(text: string): string {
  let labeled = false;
  const printable = text
    .replace(TERMINAL_LINE_BREAK_RE, '\n')
    .replace(TERMINAL_UNSAFE_CONTROL_RE, (control) => {
      labeled = true;
      return controlLabel(control);
    });
  if (!labeled) return printable;
  const trailing = TRAILING_LINE_BREAKS_RE.exec(printable)?.[0] ?? '';
  const body = printable.slice(0, printable.length - trailing.length);
  return `${body}\n\n${TERMINAL_CONTROL_LABEL_NOTICE}${trailing}`;
}

export function buildTerminalInputBytes(text: string, bracketedPaste: boolean): string {
  const printable = toTerminalPromptText(text);
  return bracketedPaste ? `${BRACKETED_PASTE_START}${printable}${BRACKETED_PASTE_END}` : printable;
}

export const BRACKETED_PASTE_ENABLE_MARKER = '\x1b[?2004h';
export const BRACKETED_PASTE_DISABLE_MARKER = '\x1b[?2004l';
const HERMES_INJECT_DEBOUNCE_MS = 300;
const HERMES_INJECT_CAP_MS = 4000;
const WINDOWS_INJECT_SETTLE_MS = 800;
const WINDOWS_INJECT_CAP_MS = 4000;
const WINDOWS_STARTUP_INJECTION: NonNullable<TerminalCliInfo['startupInjection']> = {
  submit: '\r',
  readyMarker: BRACKETED_PASTE_ENABLE_MARKER,
  settleMs: WINDOWS_INJECT_SETTLE_MS,
  capMs: WINDOWS_INJECT_CAP_MS,
};

const CLAUDE_CODE_RUNNING = new RegExp(
  [
    String.raw`\u001b\[\?2004h\u001b\[\?2031h\u001b\[\?1004h`,
    String.raw`\u001b\][02];(?:\S )?Claude Code(?:\u0007|\u001b\\)`,
  ].join('|'),
  'u',
);

const CURSOR_SHOWN = `${ESC}[?25h`;
const ALTERNATE_SCREEN_LEFT = `${ESC}[?1049l`;
const COPILOT_INPUT_PROMPT = new RegExp(`${ESC}\\[m\u276f`, 'u');

export const TERMINAL_CLIS = {
  claude: {
    bin: 'claude',
    displayName: 'Claude',
    docsUrl: 'https://docs.claude.com/en/docs/claude-code',
    handoffTarget: 'claude-code',
    startupDialog: {
      marker: 'trust this folder',
      answered: BRACKETED_PASTE_DISABLE_MARKER,
      cliRunning: CLAUDE_CODE_RUNNING,
    },
  },
  codex: {
    bin: 'codex',
    displayName: 'Codex',
    docsUrl: 'https://developers.openai.com/codex/cli',
    handoffTarget: 'codex',
  },
  copilot: {
    bin: 'copilot',
    displayName: 'GitHub Copilot',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started',
    handoffTarget: 'copilot',
    promptFlag: '--interactive',
    startupDialog: {
      marker: 'Confirm folder trust',
      answered: CURSOR_SHOWN,
      cliRunning: COPILOT_INPUT_PROMPT,
      exited: ALTERNATE_SCREEN_LEFT,
      deliverOnlyWhenRunning: true,
    },
  },
  cursor: {
    bin: 'cursor-agent',
    displayName: 'Cursor',
    docsUrl: 'https://cursor.com/docs/cli/overview',
    handoffTarget: 'cursor',
  },
  opencode: {
    bin: 'opencode',
    displayName: 'OpenCode',
    docsUrl: 'https://opencode.ai/docs',
    handoffTarget: 'opencode',
    promptFlag: '--prompt',
  },
  pi: {
    bin: 'pi',
    displayName: 'Pi',
    docsUrl: 'https://pi.dev',
    handoffTarget: 'pi',
  },
  antigravity: {
    bin: 'agy',
    displayName: 'Antigravity',
    docsUrl: 'https://antigravity.google/docs/cli-getting-started',
    handoffTarget: 'antigravity',
    promptFlag: '--prompt-interactive',
  },
  openclaw: {
    bin: 'openclaw',
    subcommand: 'chat',
    displayName: 'OpenClaw',
    docsUrl: 'https://docs.openclaw.ai/cli/tui',
    handoffTarget: 'openclaw',
    promptFlag: '--message',
  },
  hermes: {
    bin: 'hermes',
    subcommand: 'chat',
    displayName: 'Hermes',
    docsUrl: 'https://hermes-agent.nousresearch.com/docs/user-guide/cli',
    handoffTarget: 'hermes',
    startupInjection: {
      submit: '\r',
      readyMarker: BRACKETED_PASTE_ENABLE_MARKER,
      settleMs: HERMES_INJECT_DEBOUNCE_MS,
      capMs: HERMES_INJECT_CAP_MS,
    },
  },
} as const satisfies Record<TerminalCli, TerminalCliInfo>;

export const TERMINAL_CLI_IDS = [
  'claude',
  'codex',
  'opencode',
  'cursor',
  'copilot',
  'pi',
  'antigravity',
  'openclaw',
  'hermes',
] as const satisfies readonly TerminalCli[];

export interface BuildCliLaunchOptions {
  readonly mcpPreApprove?: boolean;
  readonly mcpServerName?: string;
}

export function buildWindowsCliLaunch(
  cli: TerminalCli,
  _prompt: string | null | undefined,
  opts: BuildCliLaunchOptions = {},
): TerminalLaunchCommand {
  const info: TerminalCliInfo = TERMINAL_CLIS[cli];
  if (cli === 'claude') {
    const settingsJson = buildClaudeSettingsJson(opts);
    if (settingsJson !== null) {
      const relativePath = terminalSettingsRelPath('mcp');
      return {
        executable: info.bin,
        args: [...claudeSettingsFileArgs(relativePath)],
        supportFile: {
          kind: 'claude-settings',
          relativePath,
          contents: settingsJson,
        },
      };
    }
  }
  return {
    executable: info.bin,
    args: info.subcommand ? [info.subcommand] : [],
  };
}

export function buildPosixCliLaunch(
  cli: TerminalCli,
  prompt: string | null | undefined,
  opts: BuildCliLaunchOptions = {},
): TerminalLaunchCommand {
  const info: TerminalCliInfo = TERMINAL_CLIS[cli];
  const settingsJson = cli === 'claude' ? buildClaudeSettingsJson(opts) : null;
  const fixedArgs = settingsJson !== null ? ['--settings', settingsJson] : [];
  const args = [...(info.subcommand ? [info.subcommand] : []), ...fixedArgs];
  if (info.startupInjection != null || prompt == null || prompt.length === 0) {
    return { executable: info.bin, args };
  }
  return {
    executable: info.bin,
    args: [...args, ...(info.promptFlag ? [info.promptFlag] : []), toTerminalPromptText(prompt)],
  };
}

export function startupInjectionFor(
  cli: TerminalCli,
  platform: NodeJS.Platform,
): TerminalCliInfo['startupInjection'] {
  const info: TerminalCliInfo = TERMINAL_CLIS[cli];
  return info.startupInjection ?? (platform === 'win32' ? WINDOWS_STARTUP_INJECTION : undefined);
}

export function startupDialogFor(cli: TerminalCli): TerminalCliInfo['startupDialog'] {
  const info: TerminalCliInfo = TERMINAL_CLIS[cli];
  return info.startupDialog;
}

export function buildStartupInjectionBytes(
  cli: TerminalCli,
  prompt: string | null | undefined,
  platform: NodeJS.Platform,
): string | null {
  const injection = startupInjectionFor(cli, platform);
  if (injection == null || prompt == null || prompt.length === 0) return null;
  return `${buildTerminalInputBytes(prompt, true)}${injection.submit}`;
}
