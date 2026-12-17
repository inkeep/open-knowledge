import { resolve as resolvePath } from 'node:path';
import { currentCliCommandName, isDetectedSkillInProject } from '@inkeep/openknowledge-core';
import { agentConnectionType } from '@inkeep/openknowledge-core/client-version';
import {
  BRAIN_ID_HEADER,
  classifyPublicApiError,
  createPublicApiClient,
  publicApiChangeMayHaveApplied,
  publicApiFailureDetail,
} from '@inkeep/openknowledge-core/public-api';
import { resolveBrainIdentity } from '@inkeep/openknowledge-core/shadow-repo-layout';
import { enumerateInstalledSkills } from '@inkeep/openknowledge-core/skills-catalog';
import { findEnclosingBrainRoot, resolveLockDir } from '@inkeep/openknowledge-server';
import { Command } from 'commander';
import { publicAgentIdentityHeaders, unrepresentableIdentityMessage } from '../brain/identity.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { accent, dim, error as errorColor, info, success } from '../ui/colors.ts';
import { inspectLock } from './lock-state.ts';

export function skillsCommand(): Command {
  const skills = new Command('skills').description('Manage OpenKnowledge skills for this brain.');

  addOutputFormatOptions(skills.command('installed'), 'Emit the raw enumeration as JSON.')
    .description('List every skill installed across all your agents (read-only).')
    .action((opts: OutputFormatOptions) => {
      const cwd = resolvePath(process.cwd());
      const identity = resolveBrainIdentity(findEnclosingBrainRoot(cwd)?.rootPath ?? cwd);
      const enumerated = enumerateInstalledSkills({ projectDir: identity });
      const result = {
        ...enumerated,
        skills: enumerated.skills.filter((s) => isDetectedSkillInProject(s.provenance, identity)),
      };
      if (outputFormat(opts) === 'json') {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      if (result.skills.length === 0) {
        process.stdout.write(`${dim('No installed skills found across any agent.')}\n`);
        return;
      }
      process.stdout.write(`${accent(`${result.skills.length} installed skill(s):`)}\n`);
      for (const s of result.skills) {
        const ver = s.provenance.version ? dim(` v${s.provenance.version}`) : '';
        const cap = [
          s.inert.commands && 'commands',
          s.inert.hooks && 'hooks',
          s.inert.mcp && 'mcp',
        ].filter(Boolean);
        const capStr = cap.length > 0 ? dim(` [${cap.join(', ')}]`) : '';
        process.stdout.write(
          `  ${success(s.name)}${ver}  ${dim(s.sourceHarnesses.join(', '))}${capStr}\n`,
        );
      }
      process.stdout.write(`\n${accent(`${result.packs.length} pack(s):`)}\n`);
      for (const p of result.packs) {
        process.stdout.write(
          `  ${info(p.name)} ${dim(`v${p.version}`)} — ${p.skills.length} skill(s)\n`,
        );
      }
    });

  skills
    .command('import <source>')
    .description(
      'Import a skill into this brain as versioned content (github owner/repo, a git URL, or a local path).',
    )
    .option('--skill <name>', 'Pick one skill from a multi-skill source.')
    .action(async (source: string, opts: { skill?: string }) => {
      const lockDir = resolveLockDir(process.cwd());
      const state = inspectLock(lockDir, 'server');
      if (state.status !== 'alive') {
        process.stderr.write(
          `${errorColor('Error:')} no running OpenKnowledge server for this brain. Start it with ${accent(`${currentCliCommandName()} start`)} and retry.\n`,
        );
        process.exitCode = 1;
        return;
      }
      const identity = publicAgentIdentityHeaders(process.env);
      if (identity.kind === 'unrepresentable') {
        process.stderr.write(
          `${errorColor('Error:')} ${unrepresentableIdentityMessage(identity)}\n`,
        );
        process.exitCode = 1;
        return;
      }
      const brainHeaders = {
        ...identity.headers,
        ...(state.lock.brainId !== undefined && { [BRAIN_ID_HEADER]: state.lock.brainId }),
      };
      const api = createPublicApiClient({
        origin: `http://127.0.0.1:${state.lock.port}`,
        headers: brainHeaders,
        connection: { connectionType: agentConnectionType(process.env, 'cli') },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'manual' }),
        validation: 'full',
        timeoutMs: IMPORT_TIMEOUT_MS,
      });
      let imported: Awaited<ReturnType<typeof api.brains.skills.import>>;
      try {
        imported = await api.brains.skills.import({
          brainId: 'local',
          source,
          ...(opts.skill ? { skill: opts.skill } : {}),
        });
      } catch (error) {
        const failure = classifyPublicApiError(error);
        const message =
          publicApiFailureDetail(error) ?? (error instanceof Error ? error.message : String(error));
        process.stderr.write(
          failure.kind === 'network'
            ? `${errorColor('Error:')} could not reach the server: ${message}\n`
            : publicApiChangeMayHaveApplied(failure)
              ? importOutcomeUnknown(message)
              : `${errorColor('Import failed:')} ${message}\n`,
        );
        process.exitCode = 1;
        return;
      }
      const name = imported.name;
      if (imported.outcome === 'unchanged') {
        process.stdout.write(`${info('Already imported:')} ${accent(name)} (identical content).\n`);
        return;
      }
      process.stdout.write(
        `${success('Imported')} ${accent(name)} from ${dim(imported.origin?.source ?? source)}.\n`,
      );
      if (
        imported.outcome === 'created' ||
        imported.outcome === 'replaced' ||
        imported.outcome === 'linked'
      ) {
        process.stdout.write(
          `${dim("Saved as versioned content in this brain's skill home. Scripts shown, never run.")}\n`,
        );
      }
      for (const w of imported.warnings ?? []) {
        process.stdout.write(`  ${dim(`! ${typeof w === 'string' ? w : w.detail}`)}\n`);
      }
    });

  return skills;
}

const IMPORT_TIMEOUT_MS = 5 * 60_000;

function importOutcomeUnknown(message: string): string {
  return `${errorColor('Import result unknown:')} ${message}\n${dim('The skill may already have been saved. Check before importing again.')}\n`;
}
