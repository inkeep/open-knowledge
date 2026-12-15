import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathspecArgs } from '@inkeep/openknowledge-core';
import {
  acquiredBundleTooLarge,
  discoverSkillDirs,
  fetchSource,
  parseSource,
  readSkillDirMeta,
  resolveSkillsShImportSource,
  SKILL_IMPORT_MAX_BUNDLE_FILES,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_IMPORT_MAX_TOTAL_BYTES,
  SkillFetchError,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core/skills-catalog';
import { gitExecutable } from '@inkeep/openknowledge-server';
import { SkillImportError } from './skill-import-error.ts';

const ignored = new Set(['.git', 'node_modules']);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const named = (paths: readonly string[]) => {
  const text = paths.join(', ');
  return text.length <= 4096 ? text : `${text.slice(0, 4096)}… (paths truncated)`;
};

function sourceLabel(source: string): string {
  try {
    const url = new URL(source);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return source;
  }
}

function readBrainSkillFiles(dir: string, git: boolean) {
  const oversized = acquiredBundleTooLarge(dir);
  if (oversized) throw new SkillImportError('import-source-too-large', oversized);
  const paths: { path: string; absolute: string }[] = [];
  const links: string[] = [];
  const walk = (directory: string, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name)) continue;
      const path = prefix + entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(path);
      else if (entry.isDirectory()) walk(absolute, `${path}/`);
      else if (entry.isFile()) paths.push({ path, absolute });
      else links.push(path);
    }
  };
  if (lstatSync(dir).isSymbolicLink()) links.push('.');
  else walk(dir);
  if (git) {
    const index = execFileSync(
      gitExecutable(),
      ['-C', dir, 'ls-files', '--stage', '-z', ...pathspecArgs(['.'])],
      {
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15_000,
      },
    );
    const included = new Set(paths.map((file) => file.path));
    for (const row of index.split('\0')) {
      const tab = row.indexOf('\t');
      const path = row.slice(tab + 1);
      if (row.startsWith('120000 ') && included.has(path)) links.push(path);
    }
  }
  if (links.length)
    throw new SkillImportError(
      'symlink-unsupported',
      `Refused symlink or special files: ${named(links)}. Nothing was sent.`,
    );
  if (paths.length > SKILL_IMPORT_MAX_BUNDLE_FILES)
    throw new SkillImportError(
      'import-source-too-large',
      'Brain skill imports support at most ' +
        SKILL_IMPORT_MAX_BUNDLE_FILES +
        ' files including SKILL.md. Nothing was sent.',
    );
  let total = 0;
  const raw = paths
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => {
      const bytes = readFileSync(file.absolute);
      total += bytes.byteLength;
      if (bytes.byteLength > SKILL_IMPORT_MAX_FILE_BYTES || total > SKILL_IMPORT_MAX_TOTAL_BYTES)
        throw new SkillImportError(
          'import-source-too-large',
          'Source changed while reading and exceeds the acquisition byte limits. Nothing was sent.',
        );
      return { path: file.path, bytes };
    });
  const invalid: string[] = [];
  const files = raw.map(({ path, bytes }) => {
    let content = '';
    try {
      content = decoder.decode(bytes);
    } catch {
      invalid.push(path);
    }
    if (bytes.includes(0)) invalid.push(path);
    return { path, content };
  });
  if (invalid.length)
    throw new SkillImportError(
      'binary-unsupported',
      'Refused binary or invalid UTF-8 files: ' +
        named([...new Set(invalid)]) +
        '. Nothing was sent.',
    );
  return files;
}

export async function acquireSkillSource(
  source: string,
  selected: string | undefined,
  context: { readonly cwd: string; readonly home: string },
  textOnly: boolean,
) {
  let cleanup: (() => void) | undefined;
  try {
    const marketplace = await resolveSkillsShImportSource(source, selected);
    const spec = marketplace?.spec ?? parseSource(source);
    if (!spec)
      throw new SkillImportError(
        'invalid-arguments',
        'Expected a local path, git URL, owner/repo or skills.sh source.',
      );
    if (spec.kind === 'local')
      spec.path = resolve(context.cwd, spec.path.replace(/^~(?=\/|$)/, context.home));
    const fetched = await fetchSource(spec);
    cleanup = fetched.cleanup;
    const dirs = discoverSkillDirs(fetched.dir);
    const skillName = selected ?? marketplace?.skill;
    let pick = skillName
      ? dirs.find((candidate) => candidate.name === skillName)
      : dirs.length === 1
        ? dirs[0]
        : undefined;
    if (!pick && skillName) {
      for (const candidate of dirs) {
        const oversized = acquiredBundleTooLarge(candidate.dir);
        if (oversized) throw new SkillImportError('import-source-too-large', oversized);
        if (textOnly) readBrainSkillFiles(candidate.dir, spec.kind === 'git');
        if (readSkillDirMeta(candidate.dir)?.name === skillName) {
          pick = candidate;
          break;
        }
      }
    }
    if (!pick)
      throw new SkillImportError(
        'invalid-arguments',
        dirs.length > 1
          ? 'Source has multiple skills; select one with --skill: ' +
              named(dirs.map((candidate) => candidate.name))
          : 'No matching SKILL.md was found in the source.',
      );
    const files = textOnly ? readBrainSkillFiles(pick.dir, spec.kind === 'git') : undefined;
    return {
      dir: pick.dir,
      files,
      metadata: textOnly ? readSkillDirMeta(pick.dir) : undefined,
      source: sourceLabel(source),
      ref: fetched.ref,
      publisher: marketplace?.publisher,
      upstreamSkill: pick.name,
      cleanup: fetched.cleanup,
    };
  } catch (error) {
    cleanup?.();
    if (error instanceof SkillImportError) throw error;
    if (error instanceof WebsiteSkillPolicyError)
      throw new SkillImportError('import-acquisition-failed', error.message);
    const operational =
      error instanceof SkillFetchError ||
      (error instanceof Error &&
        'code' in error &&
        (typeof error.code === 'string' || typeof error.code === 'number')) ||
      (error instanceof TypeError && error.message === 'fetch failed');
    if (!operational) throw error;
    throw new SkillImportError(
      'import-acquisition-failed',
      'Could not acquire the skill using caller-local access. Check the source and your local git credentials. Nothing was sent.',
    );
  }
}
