import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  builtinSkillContentHash,
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  openKnowledgeSkillTextFor,
  parseFrontmatterRecord,
  RESERVED_PROJECT_SKILL_NAME,
  RETIRED_PROJECT_SKILL_NAME,
} from '@inkeep/openknowledge-core';
import type { AgentBrain } from '../../shared/agent-host.ts';
import type { MirroredSkill, readBrainSkillBundles } from './skill-mirror.ts';

type ReadSkills = typeof readBrainSkillBundles;

const OPENKNOWLEDGE_SKILL_NAMES: ReadonlySet<string> = new Set([
  'openknowledge',
  RETIRED_PROJECT_SKILL_NAME,
  `${RETIRED_PROJECT_SKILL_NAME}-discovery`,
  RESERVED_PROJECT_SKILL_NAME,
  DESKTOP_PRODUCTS.oss.discoverySkillDirName,
]);

export function isOpenKnowledgeSkillName(name: string): boolean {
  return OPENKNOWLEDGE_SKILL_NAMES.has(name) || /^openknowledge-internal-[0-9a-f]{16}$/.test(name);
}

type CommandOf = Pick<AgentBrain, 'cli'>;

async function readSkillFolder(dir: string, brain: CommandOf): Promise<MirroredSkill> {
  const product = currentDesktopProduct();
  const names = { cliCommandName: brain.cli.commandName, productName: product.productName };
  const files = new Map<string, string>();
  const visit = async (folder: string, prefix: string): Promise<void> => {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) await visit(join(folder, item.name), relative);
      else if (item.isFile()) {
        const text = await readFile(join(folder, item.name), 'utf8');
        files.set(relative, openKnowledgeSkillTextFor(text, names));
      }
    }
  };
  await visit(dir, '');
  const description = parseFrontmatterRecord(files.get('SKILL.md') ?? '')?.description;
  return {
    name: product.discoverySkillDirName,
    description: typeof description === 'string' ? description : '',
    files,
  };
}

export function bundledOpenKnowledgeSkill(bundledDir: () => string) {
  return async (brain: CommandOf): Promise<MirroredSkill[]> => [
    await readSkillFolder(bundledDir(), brain),
  ];
}

export function withOpenKnowledgeSkill(
  read: ReadSkills,
  bundledDir: () => string,
  onReplaced: (path: string, brainKey: string) => void = () => {},
): ReadSkills {
  return async (...args) => {
    const bundles = await read(...args);
    const bundled = await readSkillFolder(bundledDir(), args[0]);
    const contentHash = (bundle: MirroredSkill) =>
      builtinSkillContentHash([...bundle.files].map(([path, text]) => ({ path, text })));
    const bundledHash = await contentHash(bundled);
    for (const own of bundles.filter(({ name }) => isOpenKnowledgeSkillName(name))) {
      const matches = own.name === bundled.name && (await contentHash(own)) === bundledHash;
      if (!matches && own.sourcePath !== undefined) onReplaced(own.sourcePath, args[0].key);
    }
    return [...bundles.filter(({ name }) => !isOpenKnowledgeSkillName(name)), bundled];
  };
}

export function withoutOpenKnowledgeSkill(read: ReadSkills): ReadSkills {
  return async (...args) =>
    (await read(...args)).filter(({ name }) => !isOpenKnowledgeSkillName(name));
}
