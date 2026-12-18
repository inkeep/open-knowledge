import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PLACEHOLDER_VERSION, RELEASE_STAMP } from './write-release-stamp.mjs';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const REQUIRED_PACK_FILES = [
  'README.md',
  'dist/cli.mjs',
  'dist/parse-worker.mjs',
  'dist/imported-folder-check-worker.mjs',
  'dist/public/index.html',
  'dist/LICENSE',
  'dist/THIRD_PARTY_NOTICES.md',
  'dist/native/native-config.win32-x64-msvc.node',
  'dist/native/native-config.win32-arm64-msvc.node',
  'dist/assets/skills/discovery/SKILL.md',
  'dist/assets/skills/write-skill/SKILL.md',
  'dist/assets/skills/write-skill/references/pressure-testing.md',
  'dist/assets/skills/write-skill/references/description-optimization.md',
  'project/openknowledge.mjs',
];

export const REQUIRED_KEYWORDS = ['knowledge-base', 'markdown', 'local-first', 'mcp', 'ai', 'cli'];

export const FORBIDDEN_PACK_PREFIXES = ['scripts/', 'src/', 'tests/'];

const BRAIN_CLI_ENTRY = 'project/openknowledge.mjs';

export function validatePackageSurface(packageJson, pack) {
  const errors = [];
  const packedFiles = new Set(pack.files.map((file) => file.path));

  if (!isDeepStrictEqual(packageJson.exports, {}))
    errors.push('packed exports must be an empty object');
  if (!isDeepStrictEqual(packageJson.publishConfig, { access: 'public' }))
    errors.push('packed publishConfig must contain only public access');

  if (
    !packageJson.bin ||
    Object.keys(packageJson.bin).length !== 1 ||
    packageJson.bin.openknowledge !== 'dist/cli.mjs'
  ) {
    errors.push('package bin must expose only openknowledge at dist/cli.mjs');
  }

  if (
    typeof packageJson.version === 'string' &&
    packageJson.version !== PLACEHOLDER_VERSION &&
    !packedFiles.has(RELEASE_STAMP)
  )
    errors.push(
      `packed artifact is missing ${RELEASE_STAMP}, so version ${packageJson.version} would report itself as a development build`,
    );
  for (const file of REQUIRED_PACK_FILES) {
    if (!packedFiles.has(file)) errors.push(`packed artifact is missing ${file}`);
  }
  for (const file of packedFiles) {
    if (file === 'dist/index.mjs' || file === 'dist/index.d.mts') {
      errors.push(`packed artifact must not ship ${file} (workspace library)`);
    }
    if (basename(file) === '_changelog.md' || file.includes('.private.')) {
      errors.push(`packed artifact must not ship ${file} (editing history or private file)`);
    }
    if (
      file !== BRAIN_CLI_ENTRY &&
      /(?:^|\/)(?:open-?knowledge\.mjs|project-graph\.json)$/.test(file)
    )
      errors.push(
        `packed artifact must ship the project command line only at ${BRAIN_CLI_ENTRY}, not ${file}`,
      );
    const prefix = FORBIDDEN_PACK_PREFIXES.find((candidate) => file.startsWith(candidate));
    if (prefix) errors.push(`packed artifact must not ship ${file} (dev-only ${prefix} tree)`);
  }

  if (typeof packageJson.description !== 'string' || packageJson.description.trim().length < 40) {
    errors.push('package description must be at least 40 characters');
  }
  if (packageJson.homepage !== 'https://openknowledge.com') {
    errors.push('package homepage must be https://openknowledge.com');
  }

  const keywords = new Set(Array.isArray(packageJson.keywords) ? packageJson.keywords : []);
  for (const keyword of REQUIRED_KEYWORDS) {
    if (!keywords.has(keyword)) errors.push(`package keywords are missing ${keyword}`);
  }

  return errors;
}

class PackageSurfaceViolation extends Error {}

function packForInspection(packageRoot) {
  const scratch = mkdtempSync(join(tmpdir(), 'openknowledge-pack-'));
  try {
    const archive = join(scratch, 'package.tgz');
    const pack = JSON.parse(
      execFileSync('pnpm', ['pack', '--json', '--out', archive], {
        cwd: packageRoot,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      }),
    );
    if (
      !Array.isArray(pack?.files) ||
      pack.files.length === 0 ||
      pack.files.some((file) => typeof file?.path !== 'string' || !file.path)
    ) {
      throw new Error('pnpm pack did not return a valid file inventory for one package');
    }
    const packageJson = JSON.parse(
      execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }),
    );
    return { packageJson, pack };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function verifyPackageSurface(packageRoot = PACKAGE_ROOT) {
  const { packageJson, pack } = packForInspection(packageRoot);
  const errors = validatePackageSurface(packageJson, pack);

  if (errors.length > 0) {
    throw new PackageSurfaceViolation(
      `Package surface verification failed:\n- ${errors.join('\n- ')}`,
    );
  }

  console.log(`Package surface verified (${pack.files.length} packed files).`);
}

if (import.meta.main) {
  try {
    verifyPackageSurface();
  } catch (error) {
    if (error instanceof PackageSurfaceViolation) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      console.error(`NOT-RUN: could not inspect the package: ${error.stack}`);
      process.exitCode = 77;
    }
  }
}
