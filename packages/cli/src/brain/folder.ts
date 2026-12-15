import { homedir } from 'node:os';
import type { LocalCommand } from './generator/index.ts';
import type { BrainIo } from './output.ts';
import { type BrainRoutingOptions, hasBrainPin } from './routing.ts';
import { object, UsageError } from './schema.ts';

export async function runLocalCommand(
  call: LocalCommand,
  routing: BrainRoutingOptions,
  io: BrainIo,
): Promise<number | undefined> {
  const installed = call.tool === 'skills' && call.operation === 'installed';
  if (call.tool === 'skills' && call.scope === 'global') {
    const { importGlobalSkill } = await import('./global-skill-import.ts');
    return importGlobalSkill(call, routing.home ?? homedir(), io);
  }
  if (!installed && (call.arguments.brain !== undefined || (await hasBrainPin(routing))))
    return undefined;
  const { findEnclosingBrainRoot } = await import('@inkeep/openknowledge-server/server-discovery');
  const folder = findEnclosingBrainRoot(call.context.cwd);
  if (!installed && !folder) return undefined;
  if (call.tool !== 'skills') return undefined;
  if (!installed && call.operation !== 'import') {
    throw new UsageError(
      'Folder skills support import and installed. Select a brain with --brain for brain skill operations.',
    );
  }
  const op = object(call.arguments.op) ? call.arguments.op : {};
  const unsupported = [
    ...Object.keys(call.arguments).filter((key) => key !== 'op'),
    ...Object.keys(op)
      .filter((key) => !['kind', 'source', 'skill'].includes(key))
      .map((key) => `op.${key}`),
  ];
  if (unsupported.length)
    throw new UsageError(
      `Folder skills import does not support ${unsupported.join(', ')}. Select a brain with --brain to use those fields.`,
    );
  const { skillsCommand } = await import('../commands/skills.ts');
  const argv = installed
    ? ['installed', ...(call.format === 'json' ? ['--json'] : [])]
    : ['import', String(op.source), ...(typeof op.skill === 'string' ? ['--skill', op.skill] : [])];
  const previousCwd = process.cwd();
  const previousExit = process.exitCode;
  try {
    process.chdir(folder?.rootPath ?? call.context.cwd);
    process.exitCode = undefined;
    await skillsCommand().exitOverride().parseAsync(argv, { from: 'user' });
    return Number(process.exitCode ?? 0);
  } finally {
    process.chdir(previousCwd);
    process.exitCode = previousExit;
  }
}
