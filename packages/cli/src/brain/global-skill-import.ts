import { toolError, toolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import { createGlobalSkillImporter } from '@inkeep/openknowledge-server/global-skill-import';
import type { LocalCommand } from './generator/index.ts';
import { type BrainIo, printBrainResult } from './output.ts';
import { object, UsageError } from './schema.ts';
import { SkillImportError } from './skill-import-error.ts';
import { acquireSkillSource } from './skill-source.ts';

export async function importGlobalSkill(
  call: LocalCommand,
  home: string,
  io: BrainIo,
): Promise<number> {
  const op = call.arguments.op;
  if (
    call.operation !== 'import' ||
    !object(op) ||
    typeof op.source !== 'string' ||
    op.path !== undefined ||
    call.arguments.brain !== undefined ||
    Object.keys(call.arguments).some((key) => key !== 'op') ||
    Object.keys(op).some((key) => !['kind', 'source', 'skill'].includes(key))
  )
    throw new UsageError(
      'Global import takes a source and optional --skill; brain selectors, destination overrides and brain tool fields do not apply.',
    );
  try {
    const acquired = await acquireSkillSource(
      op.source,
      typeof op.skill === 'string' ? op.skill : undefined,
      { cwd: call.context.cwd, home },
      false,
    );
    try {
      const result = await createGlobalSkillImporter(home)({
        acquiredDir: acquired.dir,
        sourceLabel: acquired.source,
        ref: acquired.ref,
        publisher: acquired.publisher,
        upstreamSkill: acquired.upstreamSkill,
      });
      return printBrainResult(
        'skills',
        result.ok
          ? toolResult(result.body)
          : toolError('import-failed', result.detail ?? result.title),
        call.format,
        io,
      );
    } finally {
      acquired.cleanup();
    }
  } catch (error) {
    if (!(error instanceof SkillImportError)) throw error;
    return printBrainResult('skills', toolError(error.code, error.message), call.format, io);
  }
}
