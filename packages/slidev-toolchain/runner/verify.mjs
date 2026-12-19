import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = 'Usage: node verify.mjs <payload-root> [--natives]';
const INCOMPLETE = 'Slidev toolchain is incomplete';
const ELK = 'Slidev toolchain contains an unsupported ELK renderer';
const PLATFORM_TAG =
  /(?:^|[/._-])(aix|android|darwin|freebsd|linux|netbsd|openbsd|sunos|win32)-(arm|arm64|ia32|loong64|mips64el|ppc|ppc64|riscv64|s390x|x64)(?=$|[/._-])/g;
const LIBC_TAG = /(?:^|[/._-])(musl|gnu|glibc)(?=$|[/._-])/;
const ESBUILD_PLATFORM_PACKAGE = /^@esbuild\/[a-z0-9]+-[a-z0-9]+$/;

const exitWith = (status, message) => {
  process.stderr.write(`${message}\n`);
  process.exit(status);
};
const refuse = (message) => exitWith(2, message);
const readJson = (file) => JSON.parse(readFileSync(confinedPath(file), 'utf8'));

function canonicalPath(file) {
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (error.code !== 'EISDIR') throw error;
    return realpathSync(file);
  }
}

function parseArguments(args) {
  const positional = args.filter((arg) => arg !== '--natives');
  if (positional.length !== 1 || positional[0].startsWith('-') || args.length > 2)
    exitWith(1, USAGE);
  const root = resolve(positional[0]);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory())
    exitWith(1, `${USAGE}\n${root} is not a directory`);
  return { root: canonicalPath(root), natives: args.includes('--natives') };
}

function installRoots(root) {
  const runner = canonicalPath(import.meta.dirname);
  const workspace = resolve(runner, '../../..');
  if (runner !== join(workspace, 'packages/slidev-toolchain/runner')) return [root];
  const store = join(workspace, 'node_modules/.pnpm');
  const cli = join(root, 'node_modules/@slidev/cli');
  if (!existsSync(store) || !existsSync(cli)) return [root];
  const canonicalStore = canonicalPath(store);
  return contains(canonicalStore, canonicalPath(cli)) ? [root, canonicalStore] : [root];
}

function contains(directory, file) {
  const path = relative(directory, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

function containingRoot(file) {
  return roots.find((dir) => contains(dir, file));
}

function installBoundary(file) {
  const boundary = containingRoot(file);
  if (!boundary) refuse(`${INCOMPLETE}: ${file} is outside the install root`);
  return boundary;
}

function confinedPath(file, directory = installBoundary(file)) {
  const path = canonicalPath(file);
  if (!contains(directory, path)) refuse(`${INCOMPLETE}: ${file} is outside the install root`);
  return path;
}

function packageManifest(from, name, entry = 'package.json') {
  const dir = installedPackage(dirname(from), name);
  if (!dir) refuse(`${INCOMPLETE}: ${name} is missing`);
  const specifier = entry ? `${name}/${entry}` : name;
  try {
    confinedPath(createRequire(from).resolve(specifier), dir);
    return join(dir, 'package.json');
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND') refuse(`${INCOMPLETE}: ${specifier} is missing`);
    throw error;
  }
}

function barePackageName(specifier) {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.includes(':')
  )
    return undefined;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  return parts[0];
}

function isMissingModuleFailure(error, missingMessages, seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND') return true;
  if (
    typeof error.message === 'string' &&
    missingMessages.some((message) => error.message.includes(message))
  )
    return true;
  if (
    Array.isArray(error.errors) &&
    error.errors.some((entry) => isMissingModuleFailure(entry, missingMessages, seen))
  )
    return true;
  return isMissingModuleFailure(error.cause, missingMessages, seen);
}

async function verifyStatically(root) {
  const manifestFile = join(root, 'package.json');
  const payloadFile = join(root, 'payload.mjs');
  for (const file of [manifestFile, payloadFile])
    if (!existsSync(file)) refuse(`${INCOMPLETE}: ${relative(root, file)} is missing`);
  const pins = readJson(manifestFile).dependencies ?? {};
  const cli = packageManifest(manifestFile, '@slidev/cli');
  const parser = packageManifest(cli, '@slidev/parser');
  const client = packageManifest(cli, '@slidev/client');
  const mermaidManifest = readJson(packageManifest(client, 'mermaid', ''));
  if (mermaidManifest.version !== '11.16.1' || mermaidManifest.dependencies?.elkjs)
    refuse('Slidev toolchain Mermaid must use the supported non-ELK renderer');
  const modules = join(root, 'node_modules');
  if (existsSync(join(modules, 'elkjs'))) refuse(ELK);
  const flatMermaid = join(modules, 'mermaid', 'package.json');
  if (existsSync(flatMermaid) && readJson(flatMermaid).version.startsWith('12.')) refuse(ELK);
  for (const name of ['carbon', 'ph', 'svg-spinners']) {
    const collection = `@iconify-json/${name}/icons.json`;
    try {
      const parsed = readJson(resolve(dirname(cli), '../..', collection));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !parsed.icons ||
        typeof parsed.icons !== 'object' ||
        Array.isArray(parsed.icons)
      )
        refuse(`${INCOMPLETE}: ${collection} has an invalid icon map`);
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code)
      ) {
        const reason = error instanceof SyntaxError ? 'invalid JSON' : error.code;
        refuse(`${INCOMPLETE}: cannot read ${collection} (${reason})`);
      }
      throw error;
    }
  }
  const virtualStore = join(modules, '.pnpm');
  if (
    existsSync(virtualStore) &&
    readdirSync(confinedPath(virtualStore)).some((name) => /^elkjs@|^mermaid@12\./.test(name))
  )
    refuse(ELK);
  const theme = packageManifest(manifestFile, '@slidev/theme-default');
  const floating = packageManifest(manifestFile, 'floating-vue', 'dist/style.css');
  for (const [file, version] of [
    [cli, pins['@slidev/cli']],
    [parser, pins['@slidev/cli']],
    [theme, pins['@slidev/theme-default']],
    [floating, pins['floating-vue']],
  ]) {
    if (
      typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      readJson(file).version !== version
    )
      refuse('Slidev toolchain version mismatch');
  }
  const missingMessages = [];
  const missingModuleError = (specifier, context) => {
    const code = context.conditions.includes('require')
      ? 'MODULE_NOT_FOUND'
      : 'ERR_MODULE_NOT_FOUND';
    const message = `Cannot find module '${specifier}' inside the install root`;
    missingMessages.push(message);
    return Object.assign(new Error(message), { code });
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      let result;
      try {
        result = nextResolve(specifier, context);
      } catch (error) {
        if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') {
          const firstLine = typeof error.message === 'string' ? error.message.split('\n')[0] : '';
          if (firstLine) missingMessages.push(firstLine);
          throw error;
        }
        if (error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
          const packageName = barePackageName(specifier);
          const parent = context.parentURL?.startsWith('file:')
            ? dirname(canonicalPath(fileURLToPath(context.parentURL)))
            : root;
          if (packageName && containingRoot(parent) && !installedPackage(parent, packageName))
            throw missingModuleError(specifier, context);
        }
        throw error;
      }
      if (
        result.url.startsWith('file:') &&
        !containingRoot(canonicalPath(fileURLToPath(result.url)))
      )
        throw missingModuleError(specifier, context);
      return result;
    },
  });
  const payload = await import(pathToFileURL(confinedPath(payloadFile)).href).catch((error) => {
    if (isMissingModuleFailure(error, missingMessages)) refuse(`${INCOMPLETE}: ${error.message}`);
    throw error;
  });
  if (
    !['createDataUtils', 'createServer', 'resolveOptions'].every(
      (name) => typeof payload[name] === 'function',
    ) ||
    typeof payload.parser?.load !== 'function' ||
    typeof payload.parser?.resolveConfig !== 'function'
  )
    refuse(`${INCOMPLETE}: payload.mjs does not export the runner interface`);
}

function hostLibc() {
  if (process.platform !== 'linux') return undefined;
  return process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl';
}

function admits(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (list.includes(`!${value}`)) return false;
  return list.includes(value) || list.every((entry) => entry.startsWith('!'));
}

function installedPackage(from, name) {
  const boundary = installBoundary(from);
  for (let dir = from; ; dir = dirname(dir)) {
    const modules = join(dir, 'node_modules');
    const candidate = join(modules, name);
    if (!contains(modules, candidate)) return undefined;
    if (basename(dir) !== 'node_modules' && existsSync(join(candidate, 'package.json'))) {
      const pkg = canonicalPath(candidate);
      installBoundary(pkg);
      confinedPath(join(pkg, 'package.json'), pkg);
      return pkg;
    }
    if (relative(boundary, dir) === '') return undefined;
  }
}

function hostClosure(root, forHost) {
  const visited = new Set();
  const host = [];
  const pending = [{ dir: root, name: '' }];
  while (pending.length > 0) {
    const { dir, name: requested } = pending.pop();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const pkg = readJson(join(dir, 'package.json'));
    if (!forHost(pkg)) continue;
    host.push({ dir, esbuild: ESBUILD_PLATFORM_PACKAGE.test(requested) && requested === pkg.name });
    const optional = new Set([
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
    for (const name of new Set([...Object.keys(pkg.dependencies ?? {}), ...optional])) {
      const found = installedPackage(dir, name);
      if (found) pending.push({ dir: found, name });
      else if (!optional.has(name))
        refuse(`${INCOMPLETE}: ${name}, a dependency of ${pkg.name}, is missing`);
    }
  }
  return host;
}

function nativeFiles(dir, loadable, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return nativeFiles(path, loadable, base);
    return entry.name.endsWith('.node') && loadable(relative(base, path).split(sep).join('/'))
      ? [path]
      : [];
  });
}

function nativeFile(file) {
  try {
    const path = confinedPath(file);
    if (!statSync(path).isFile()) refuse(`${INCOMPLETE}: ${file} is not a file`);
    return path;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code))
      refuse(`${INCOMPLETE}: ${error.message}`);
    throw error;
  }
}

function verifyNatives(root) {
  const libc = hostLibc();
  const forHost = (pkg) =>
    admits(pkg.os, process.platform) &&
    admits(pkg.cpu, process.arch) &&
    (libc === undefined || admits(pkg.libc, libc));
  const loadable = (path) => {
    for (const [, platform, arch] of path.matchAll(PLATFORM_TAG))
      if (platform !== process.platform || arch !== process.arch) return false;
    const tag = LIBC_TAG.exec(path)?.[1];
    return tag === undefined || libc === (tag === 'musl' ? 'musl' : 'glibc');
  };
  const closure = hostClosure(root, forHost);
  const esbuilds = closure
    .filter(({ esbuild }) => esbuild)
    .map(({ dir }) =>
      nativeFile(join(dir, process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild')),
    );
  const addons = closure.flatMap(({ dir }) => nativeFiles(dir, loadable));
  const load = createRequire(import.meta.url);
  for (const addon of addons) {
    const path = nativeFile(addon);
    try {
      load(path);
    } catch (error) {
      refuse(`Slidev toolchain native ${relative(root, addon)} cannot load: ${error.message}`);
    }
  }
  if (esbuilds.length === 0) refuse(`${INCOMPLETE}: no esbuild executable for this platform`);
  for (const esbuild of esbuilds) {
    const ran = spawnSync(esbuild, ['--version'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    if (ran.error || ran.signal || ran.status !== 0)
      refuse(
        `Slidev toolchain esbuild ${relative(root, esbuild)} cannot run: ${ran.error?.code ?? ran.signal ?? `exit ${ran.status}`}`,
      );
  }
  process.stdout.write(
    `Slidev toolchain natives verified: ${addons.length} .node files loaded, ${esbuilds.length} esbuild executables ran\n`,
  );
}

const { root, natives } = parseArguments(process.argv.slice(2));
const roots = installRoots(root);
await verifyStatically(root);
if (natives) verifyNatives(root);
