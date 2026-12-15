import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVitest } from 'vitest/node';

const SHARD = /--shard=(\d+\/\d+)/;

function canonicalPath(path: string): string {
  return join(realpathSync(dirname(path)), basename(path));
}

export type PackageSlice = { listed: string[]; ran: string[] };

export function packageShards(packageUrl: URL): string[] {
  const scripts: Record<string, string> = JSON.parse(
    readFileSync(new URL('./package.json', packageUrl), 'utf8'),
  ).scripts;
  return Object.values(scripts)
    .flatMap((script) => SHARD.exec(script)?.slice(1) ?? [])
    .toSorted();
}

export async function packageSlice(
  packageUrl: URL,
  shard: string,
  added: readonly string[] = [],
): Promise<PackageSlice> {
  const root = fileURLToPath(packageUrl);
  const vitest = await createVitest({ root, config: 'vitest.config.ts', watch: false, shard });
  try {
    const sequencer = new vitest.config.sequence.sequencer(vitest);
    const found = await vitest.getRelevantTestSpecifications();
    const project = found[0]?.project;
    if (project === undefined) throw new Error(`${root} lists no test file`);
    const specs = [...found, ...added.map((path) => project.createSpecification(join(root, path)))];
    const canonicalRoot = canonicalPath(root);
    const pathOf = (moduleId: string) =>
      relative(canonicalRoot, canonicalPath(moduleId)).split(sep).join('/');
    return {
      listed: [...new Set(specs.map((spec) => pathOf(spec.moduleId)))].toSorted(),
      ran: (await sequencer.shard(specs)).map((spec) => pathOf(spec.moduleId)),
    };
  } finally {
    await vitest.close();
  }
}
