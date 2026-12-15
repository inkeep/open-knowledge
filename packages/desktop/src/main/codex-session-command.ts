import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { shellSingleQuote } from '@inkeep/openknowledge-core';
import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { type CodexMcpServer, codexTerminalSessionArgs } from '@inkeep/openknowledge-server';

const SESSION_COMMANDS_FOLDER = 'bin';
const LOOPBACK_ASSIGNMENT = `${LOOPBACK_VIA_SANDBOX_PROXY_ENV}=${LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex}`;

export interface CodexSessionCommandOptions {
  readonly platform: NodeJS.Platform;
  readonly sessionFolder: string;
  readonly allowedHosts: readonly string[];
  readonly mcpServer?: CodexMcpServer;
}

export async function writeCodexSessionCommand(
  options: CodexSessionCommandOptions,
): Promise<string> {
  const folder = join(options.sessionFolder, SESSION_COMMANDS_FOLDER);
  const args = codexTerminalSessionArgs({
    allowedHosts: options.allowedHosts,
    ...(options.mcpServer === undefined ? {} : { mcpServer: options.mcpServer }),
  });
  const [name, contents] =
    options.platform === 'win32'
      ? ['codex.cmd', windowsCommand(folder, args)]
      : ['codex', posixCommand(folder, args)];
  const command = join(folder, name);
  await mkdir(folder, { mode: 0o700 });
  await writeFile(command, contents, { mode: 0o700, flag: 'wx' });
  return command;
}

function posixCommand(folder: string, args: readonly string[]): string {
  return [
    '#!/bin/sh',
    `session_commands=${shellSingleQuote(folder)}`,
    'IFS=:',
    'set -f',
    'for dir in $PATH; do',
    '  case $dir in /*) ;; *) continue ;; esac',
    '  [ "$dir" != "$session_commands" ] && [ -f "$dir/codex" ] && [ -x "$dir/codex" ] || continue',
    `  ${LOOPBACK_ASSIGNMENT}`,
    `  export ${LOOPBACK_VIA_SANDBOX_PROXY_ENV}`,
    `  exec "$dir/codex" ${args.map(shellSingleQuote).join(' ')} "$@"`,
    'done',
    "echo 'codex: command not found' >&2",
    'exit 127',
    '',
  ].join('\n');
}

const UNSAFE_IN_BATCH_CALL = /[%^&|<>\p{Cc}]/u;

function windowsArg(arg: string): string {
  if (UNSAFE_IN_BATCH_CALL.test(arg)) {
    throw new Error(`a Codex session command cannot pass ${JSON.stringify(arg)} through cmd`);
  }
  return `"${arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1')}"`;
}

function windowsCommand(folder: string, args: readonly string[]): string {
  const own = `${folder}\\`.replaceAll('%', '%%');
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    `set "${LOOPBACK_ASSIGNMENT}"`,
    'set "__ok_codex="',
    `for /f "delims=" %%C in ('%SystemRoot%\\System32\\where.exe $PATH:codex 2^>nul') do if not defined __ok_codex if /i not "%%~dpC"=="${own}" for %%X in (.exe .cmd .bat .com) do if /i "%%~xC"=="%%X" set "__ok_codex=%%~C"`,
    'if not defined __ok_codex goto missing',
    `call "%__ok_codex%" ${args.map(windowsArg).join(' ')} %*`,
    'exit /b %ERRORLEVEL%',
    ':missing',
    '>&2 echo codex: command not found',
    'exit /b 9009',
    '',
  ].join('\r\n');
}
