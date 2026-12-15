import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadScopeConfig,
  SCOPE_CONFIG_FILENAME,
  ScopeConfigError,
  ScopeConfigMissingError,
  UNSUPPORTED_GLOB_SYNTAX,
} from './config.mjs';
import { hashDialectsFor } from './extract-hash.mjs';
import { GRAMMAR_EXTRACTORS } from './extractors.mjs';
import { isFresh, sourceDigest } from './freshness.mjs';

const REGEX_METACHARACTERS = /[.+^${}()|[\]\\]/g;
const INDEXED_GIT_CONFIG_ENTRY = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

export function globToRegExp(glob) {
  if (UNSUPPORTED_GLOB_SYNTAX.test(glob)) {
    throw new Error(
      `unsupported glob syntax in ${glob}: this matcher implements only *, **, and literal segments. ` +
        'Compiling anything else to a literal or a live regex silently mis-scopes a unit; extend the matcher deliberately instead.',
    );
  }
  const segments = glob.split('/');
  let pattern = '^';
  segments.forEach((segment, index) => {
    const isLast = index === segments.length - 1;
    if (segment === '**') {
      pattern += isLast ? '.*' : '(?:.*/)?';
      return;
    }
    pattern += segment.replace(REGEX_METACHARACTERS, '\\$&').replace(/\*/g, '[^/]*');
    if (!isLast) pattern += '/';
  });
  return new RegExp(`${pattern}$`);
}

export function normalizeRelativePath(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function gitEnvironment(base = process.env) {
  const {
    GIT_DIR: _gitDir,
    GIT_WORK_TREE: _gitWorkTree,
    GIT_COMMON_DIR: _gitCommonDir,
    GIT_INDEX_FILE: _gitIndexFile,
    GIT_OBJECT_DIRECTORY: _gitObjectDirectory,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: _gitAlternateObjectDirectories,
    GIT_NAMESPACE: _gitNamespace,
    GIT_PREFIX: _gitPrefix,
    GIT_CEILING_DIRECTORIES: _gitCeilingDirectories,
    GIT_DISCOVERY_ACROSS_FILESYSTEM: _gitDiscoveryAcrossFilesystem,
    GIT_CONFIG_PARAMETERS: _gitConfigParameters,
    GIT_CONFIG_COUNT: _gitConfigCount,
    ...env
  } = base;
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !INDEXED_GIT_CONFIG_ENTRY.test(name)),
    ),
    LC_ALL: 'C',
  };
}

function runGit(repoRoot, args, input) {
  return spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: gitEnvironment(),
    input,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function describeSpawnFailure(result) {
  const outcome = result.signal
    ? `killed by ${result.signal}`
    : result.status === null
      ? 'no exit status'
      : `exit ${result.status}`;
  const detail = [result.error?.message, result.stderr?.trim()].filter(Boolean).join('; ');
  return detail ? `${outcome} (${detail})` : outcome;
}

function gitIgnoredPaths(repoRoot, relPaths) {
  if (relPaths.length === 0) return new Set();
  const index = runGit(repoRoot, ['ls-files', '--cached', '-z']);
  let paths = relPaths;
  let flags = [];
  if (!index.error && index.status === 0) {
    const trackedPaths = index.stdout.split('\0').filter(Boolean);
    const tracked = new Set(trackedPaths);
    const indexedAncestor = relPaths.some((path) => {
      for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
        if (tracked.has(path.slice(0, at))) return true;
      }
      return false;
    });
    if (!indexedAncestor) {
      for (const path of trackedPaths) {
        for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
          tracked.add(path.slice(0, at));
        }
      }
      paths = relPaths.filter((path) => !tracked.has(path));
      flags = ['--no-index'];
    }
  }
  if (paths.length === 0) return new Set();
  const result = runGit(
    repoRoot,
    ['check-ignore', '--stdin', '-z', ...flags],
    `${paths.join('\0')}\0`,
  );
  if (result.status === 1) return new Set();
  if (result.status === 128 && /not a git repository/i.test(result.stderr)) return new Set();
  if (result.error || result.status !== 0) {
    throw new Error(`git check-ignore failed in ${repoRoot}: ${describeSpawnFailure(result)}`, {
      cause: result.error,
    });
  }
  return new Set(result.stdout.split('\0').filter(Boolean).map(normalizeRelativePath));
}

const compile = (globs) => globs.map(globToRegExp);

function extensionOf(relPath) {
  const name = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
}

function familiesByExtension(config) {
  const byExtension = new Map();
  for (const family of Object.values(config.families)) {
    for (const extension of family.extensions) {
      const claimed = byExtension.get(extension);
      if (claimed === undefined) {
        byExtension.set(extension, {
          extractor: family.extractor,
          extensions: new Set(family.extensions),
        });
        continue;
      }
      if (claimed.extractor !== family.extractor) {
        throw new ScopeConfigError({
          configPath: config.configPath,
          key: `families.${family.id}.extractor`,
          detail:
            `claims ${extension} for extractor ${family.extractor}, which another family already ` +
            `claims for ${claimed.extractor}. One extension reads under one grammar; two would ` +
            'make the extractor a coin flip over which family matched first.',
        });
      }
      for (const other of family.extensions) claimed.extensions.add(other);
    }
  }
  return new Map(
    [...byExtension].map(([extension, claim]) => [
      extension,
      { extractor: claim.extractor, extensions: [...claim.extensions] },
    ]),
  );
}

function assertGrammarContract(config) {
  const byExtension = new Map();
  for (const [id, family] of Object.entries(config.families)) {
    if (!GRAMMAR_EXTRACTORS.includes(family.extractor)) {
      throw new ScopeConfigError({
        configPath: config.configPath,
        key: `families.${id}.extractor`,
        detail:
          `names ${family.extractor}, which no extractor implements. The declared extractors are ` +
          `${GRAMMAR_EXTRACTORS.join(', ')}; a family the predicate cannot read would fail at the ` +
          'first file rather than here, where the config can still be corrected.',
      });
    }
    if (family.extractor === 'hash-family') {
      const unreadable = family.extensions.filter(
        (extension) => hashDialectsFor([extension])[0] === undefined,
      );
      if (unreadable.length > 0) {
        throw new ScopeConfigError({
          configPath: config.configPath,
          key: `families.${id}.extensions`,
          detail:
            `declare ${unreadable.join(', ')}, which no hash dialect reads. Each dialect ships ` +
            'with its own comment-position reference, so a file under an unregistered extension ' +
            'would be lexed under a neighbouring grammar rather than refused.',
        });
      }
    }
    for (const extension of family.extensions) byExtension.set(extension, family.extractor);
  }
  config.units.forEach((unit, index) => {
    const family = config.families[unit.family];
    for (const file of unit.files) {
      const extension = extensionOf(file);
      if (extension === '' && family.extractor === 'c-family') {
        throw new ScopeConfigError({
          configPath: config.configPath,
          key: `units[${index}].files`,
          detail:
            `unit ${unit.id} lists ${file}, which carries no extension, under c-family. That ` +
            'extractor takes its file class from the extension, so an extensionless path silently ' +
            'reads as TypeScript; a shell hook listed here would report clean rather than being ' +
            'refused. Give the path an extension its family declares, or declare it under a ' +
            'family whose extractor matches its grammar.',
        });
      }
      if (extension === '') continue;
      const claimed = byExtension.get(extension);
      if (claimed === family.extractor) continue;
      throw new ScopeConfigError({
        configPath: config.configPath,
        key: `units[${index}].files`,
        detail:
          `unit ${unit.id} lists ${file}, whose extension ${extension} ${
            claimed === undefined
              ? 'no family claims'
              : `family extractor ${claimed} claims, while this unit declares ${family.extractor}`
          }. The unit would read it under ${family.extractor} regardless, and reading a file under ` +
          'the wrong grammar reports a clean file rather than refusing.',
      });
    }
  });
}

function compileScope(config) {
  assertGrammarContract(config);
  const excludeRes = compile(config.exclude);
  const includeRes = compile(config.include);
  const unitRes = config.units.map((unit) => ({
    id: unit.id,
    family: config.families[unit.family],
    regexes: compile(unit.include),
  }));
  const byExtension = familiesByExtension(config);
  const isExcluded = (relPath) => excludeRes.some((re) => re.test(normalizeRelativePath(relPath)));
  const isInScope = (relPath) => {
    const path = normalizeRelativePath(relPath);
    if (excludeRes.some((re) => re.test(path))) return false;
    return includeRes.some((re) => re.test(path));
  };
  const unitEntryFor = (relPath) => {
    const path = normalizeRelativePath(relPath);
    if (isExcluded(path)) return null;
    return unitRes.find((unit) => unit.regexes.some((re) => re.test(path))) ?? null;
  };
  return {
    config,
    isExcluded,
    isInScope,
    unitFor(relPath) {
      return unitEntryFor(relPath)?.id ?? null;
    },
    familyFor(relPath) {
      const path = normalizeRelativePath(relPath);
      const unit = unitEntryFor(path);
      if (unit !== null) {
        return { extractor: unit.family.extractor, extensions: unit.family.extensions };
      }
      return byExtension.get(extensionOf(path)) ?? null;
    },
    pruneDirectories: new Set(config.pruneDirectories),
  };
}

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export const SUBJECT_ROOT = canonicalPath(join(MODULE_DIR, '..', '..'));

const scopeCache = new Map();

export function scopeForRoot(root) {
  const key = canonicalPath(root);
  const configPath = join(root, SCOPE_CONFIG_FILENAME);
  const digest = sourceDigest(configPath);
  const cached = scopeCache.get(key);
  if (isFresh(cached, digest)) return cached.scope;
  const config = loadScopeConfig(root);
  if (config === null) {
    scopeCache.delete(key);
    throw new ScopeConfigMissingError({ root, configPath });
  }
  const scope = compileScope(config);
  scopeCache.set(key, { scope, digest });
  return scope;
}

export function diagnoseScope(root) {
  try {
    return { status: 'ok', root, scope: scopeForRoot(root) };
  } catch (error) {
    if (error instanceof ScopeConfigMissingError) {
      return {
        status: 'missing',
        root,
        configPath: error.configPath,
        message: error.message,
      };
    }
    if (error instanceof ScopeConfigError) {
      return {
        status: 'invalid',
        root,
        configPath: error.configPath,
        key: error.key,
        message: `scope-config: UNREADABLE. ${error.message}`,
      };
    }
    throw error;
  }
}

export function subjectScope() {
  return scopeForRoot(SUBJECT_ROOT);
}

export function isExcluded(relPath) {
  return subjectScope().isExcluded(relPath);
}

export function isInScope(relPath) {
  return subjectScope().isInScope(relPath);
}

export function unitFor(relPath) {
  return subjectScope().unitFor(relPath);
}

export function familyFor(relPath) {
  return subjectScope().familyFor(relPath);
}

export function discoverInScopeFiles(repoRoot, options) {
  const { readdirSync, lstatSync, scope: providedScope } = options;
  const scope = providedScope ?? scopeForRoot(repoRoot);
  const { isInScope: inScope, pruneDirectories } = scope;
  const found = new Set();
  const walk = (absDir, relDir) => {
    let entries;
    try {
      entries = readdirSync(absDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (pruneDirectories.has(entry)) continue;
      const abs = `${absDir}/${entry}`;
      const rel = relDir === '' ? entry : `${relDir}/${entry}`;
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(abs, rel);
      else if (inScope(rel)) found.add(rel);
    }
  };
  const walkRoots = new Set(scope.config.walkRoots);
  for (const entry of readdirSync(repoRoot)) {
    const isRoot = walkRoots.has(entry);
    if (!isRoot && !inScope(entry)) continue;
    const abs = `${repoRoot}/${entry}`;
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (isRoot) walk(abs, entry);
    else if (!stat.isDirectory()) found.add(entry);
  }
  for (const unit of scope.config.units) {
    for (const file of unit.files) {
      if (found.has(file) || !inScope(file)) continue;
      let stat;
      try {
        stat = lstatSync(`${repoRoot}/${file}`);
      } catch {
        continue;
      }
      if (stat.isFile()) found.add(file);
    }
  }
  const ignored = gitIgnoredPaths(repoRoot, [...found]);
  for (const path of ignored) found.delete(path);
  return [...found].sort();
}
