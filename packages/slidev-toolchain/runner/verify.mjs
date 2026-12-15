import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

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
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function parseArguments(args) {
  const positional = args.filter((arg) => arg !== '--natives');
  if (positional.length !== 1 || positional[0].startsWith('-') || args.length > 2)
    exitWith(1, USAGE);
  const root = resolve(positional[0]);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory())
    exitWith(1, `${USAGE}\n${root} is not a directory`);
  return { root, natives: args.includes('--natives') };
}

function locate(lookup, specifier) {
  try {
    return lookup.resolve(specifier);
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND') refuse(`${INCOMPLETE}: ${specifier} is missing`);
    throw error;
  }
}

async function verifyStatically(root) {
  const manifestFile = join(root, 'package.json');
  const payloadFile = join(root, 'payload.mjs');
  for (const file of [manifestFile, payloadFile])
    if (!existsSync(file)) refuse(`${INCOMPLETE}: ${relative(root, file)} is missing`);
  const pins = readJson(manifestFile).dependencies ?? {};
  const lookup = createRequire(manifestFile);
  const cli = locate(lookup, '@slidev/cli/package.json');
  const parser = locate(createRequire(cli), '@slidev/parser/package.json');
  const client = locate(createRequire(cli), '@slidev/client/package.json');
  const mermaid = locate(createRequire(client), 'mermaid');
  const mermaidManifest = readJson(join(dirname(mermaid), '..', 'package.json'));
  if (mermaidManifest.version !== '11.16.1' || mermaidManifest.dependencies?.elkjs)
    refuse('Slidev toolchain Mermaid must use the supported non-ELK renderer');
  const modules = join(root, 'node_modules');
  if (existsSync(join(modules, 'elkjs'))) refuse(ELK);
  const flatMermaid = join(modules, 'mermaid', 'package.json');
  if (existsSync(flatMermaid) && readJson(flatMermaid).version.startsWith('12.')) refuse(ELK);
  const virtualStore = join(modules, '.pnpm');
  if (
    existsSync(virtualStore) &&
    readdirSync(virtualStore).some((name) => /^elkjs@|^mermaid@12\./.test(name))
  )
    refuse(ELK);
  const theme = locate(lookup, '@slidev/theme-default/package.json');
  const floatingStyle = locate(lookup, 'floating-vue/dist/style.css');
  for (const [file, version] of [
    [cli, pins['@slidev/cli']],
    [parser, pins['@slidev/cli']],
    [theme, pins['@slidev/theme-default']],
    [join(dirname(floatingStyle), '..', 'package.json'), pins['floating-vue']],
  ]) {
    if (
      typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      readJson(file).version !== version
    )
      refuse('Slidev toolchain version mismatch');
  }
  const payload = await import(pathToFileURL(payloadFile).href);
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
  for (let dir = from; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(manifest)) return dirname(realpathSync(manifest));
    if (dirname(dir) === dir) return undefined;
  }
}

function hostClosure(root, forHost) {
  const visited = new Set();
  const host = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const pkg = readJson(join(dir, 'package.json'));
    if (!forHost(pkg)) continue;
    host.push({ dir, name: pkg.name ?? '' });
    const optional = new Set([
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
    for (const name of new Set([...Object.keys(pkg.dependencies ?? {}), ...optional])) {
      const found = installedPackage(dir, name);
      if (found) pending.push(found);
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

function verifyNatives(payloadRoot) {
  const root = realpathSync(payloadRoot);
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
  const addons = closure.flatMap(({ dir }) => nativeFiles(dir, loadable));
  const esbuilds = closure
    .filter(({ name }) => ESBUILD_PLATFORM_PACKAGE.test(name))
    .map(({ dir }) => join(dir, process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'));
  const load = createRequire(import.meta.url);
  for (const addon of addons) {
    try {
      load(addon);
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
await verifyStatically(root);
if (natives) verifyNatives(root);
