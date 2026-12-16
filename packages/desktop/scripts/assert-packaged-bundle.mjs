import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { listAsarHeaderPaths, readAsarHeader } from './lib/asar-header.mjs';
import { BUILDER_ARCH_NAMES } from './sqlite-build-targets.mjs';

export const FORBIDDEN_BUNDLE_PATHS = [
  {
    pattern: /(^|\/)CACHEDIR\.TAG$/,
    reason: 'a build cache directory (a Rust cargo `target/` tree)',
  },
  {
    pattern: /^app\.asar\/(?!(out|node_modules)(\/|$)|package\.json$)/,
    reason: 'desktop package files outside out/, node_modules/ and package.json',
  },
  {
    pattern: /^app\.asar\/out\/renderer\//,
    reason: "a second copy of the app's bundle; out/renderer ships once, as Resources/app",
  },
  {
    pattern:
      /^(cli\/dist|app\.asar(\.unpacked)?\/node_modules\/@inkeep\/openknowledge\/dist)\/public\//,
    reason: 'a second copy of the web app; Resources/app is the only one',
  },
  {
    pattern:
      /^app\.asar(\.unpacked)?\/node_modules\/@inkeep\/openknowledge-native-config\/(?!(index\.js|package\.json|native-config\.[^/]+\.node)$)/,
    reason: 'non-runtime native-config package files',
  },
  {
    pattern: /^app\.asar(\.unpacked)?\/node_modules\/@inkeep\/[^/]+\/src\//,
    reason: 'workspace TypeScript sources, which no packaged process loads',
  },
  {
    pattern: /^app\.asar(\.unpacked)?\/(.+\/)?node_modules\/(@slidev|monaco-editor)\//,
    reason:
      'the Slidev package closure (`@slidev/*`, `monaco-editor`) in app.asar or app.asar.unpacked, which no packaged process loads',
    remedy:
      'A production dependency edge packs it, and an electron-builder.yml exclusion would only hide that edge. Find it from inside the OpenKnowledge workspace with `pnpm --filter @inkeep/open-knowledge-desktop --fail-if-no-match why --prod "@slidev/*" monaco-editor` and remove it; a Slidev package the desktop declares itself belongs in devDependencies.',
  },
  {
    pattern: /(^|\/)slidev-toolchain\//,
    reason:
      'a bundled Slidev payload; the Slidev plugin installs it from the npm lockfile in Resources/slidev-plugin',
  },
  {
    pattern: /^slidev-plugin\/(?!(package\.json|package-lock\.json|payload\.mjs)$)/,
    reason: 'Slidev plugin files beyond its npm manifest, lockfile and payload.mjs',
  },
];

const BUILD_REMEDY =
  'Run `pnpm run build:desktop` before packaging: it builds out/renderer with an absolute base, and electron-builder.yml ships that folder as Resources/app.';

export const REQUIRED_BUNDLE_PATHS = [
  {
    pattern: /^app\/index\.html$/,
    reason: "the app's main page",
    remedy: BUILD_REMEDY,
  },
  {
    pattern: /^app\/uninstall\.html$/,
    reason: "the app's uninstall page",
    remedy: BUILD_REMEDY,
  },
  {
    pattern: /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge-native-config\/index\.js$/,
    reason: "the workspace consumers' native-config loader, unpacked",
  },
  {
    pattern:
      /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge-native-config\/package\.json$/,
    reason: "the workspace consumers' native-config manifest, unpacked",
  },
  {
    pattern: /^app\.asar\/package\.json$/,
    reason: 'app.asar with its package.json',
  },
  {
    pattern: /^app\.asar\/out\/main\/utility\/brain-file-admission\.js$/,
    reason: "the main process's brain file check, inside app.asar",
  },
  {
    pattern:
      /^app\.asar\/node_modules\/@inkeep\/openknowledge-local-brain\/dist\/brain-file-admission\.mjs$/,
    reason: "the brain file check's local-brain entry, inside app.asar",
  },
  {
    pattern: /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge\/dist\/native\/index\.js$/,
    reason: "the main process's native-config loader, unpacked",
  },
  {
    pattern: /^cli\/dist\/native\/index\.js$/,
    reason: "the bundled CLI's native-config loader",
  },
  {
    pattern: /^cli\/dist\/imported-folder-check-worker\.mjs$/,
    reason: "the bundled CLI's imported folder check worker",
  },
  {
    pattern: /^locales\/en\/messages\.json$/,
    reason: "the main process's compiled menu catalog",
  },
  {
    pattern: /^slidev-runner\/native-preview\.mjs$/,
    reason: "the cloud slide compiler's runner script",
  },
  {
    pattern: /^slidev-runner\/slidev-path\.mjs$/,
    reason: "the runner's Slidev path helper",
  },
  {
    pattern: /^slidev-runner\/verify\.mjs$/,
    reason: 'the Slidev payload verifier that the plugin install runs',
  },
  {
    pattern: /^slidev-plugin\/package\.json$/,
    reason: "the Slidev plugin's npm manifest",
  },
  {
    pattern: /^slidev-plugin\/package-lock\.json$/,
    reason: "the Slidev plugin's npm lockfile",
  },
  {
    pattern: /^slidev-plugin\/payload\.mjs$/,
    reason: "the Slidev plugin's payload entry",
  },
  {
    pattern: /^LICENSE$/,
    reason: "the About panel's LICENSE, at the Resources root",
  },
  {
    pattern: /^THIRD_PARTY_NOTICES\.md$/,
    reason: "the About panel's THIRD_PARTY_NOTICES.md, at the Resources root",
  },
];

const APP_PAGES = ['app/index.html', 'app/uninstall.html'];

const PAGE_ADDRESS = /\b(?:src|href)=(["'])(.*?)\1/g;

const URL_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:/;

function isPageRelative(address) {
  return (
    address !== '' &&
    !address.startsWith('/') &&
    !address.startsWith('#') &&
    !URL_SCHEME.test(address)
  );
}

function findRelativePageAddresses(resourcesDir) {
  return APP_PAGES.flatMap((page) => {
    const path = join(resourcesDir, page);
    if (!existsSync(path)) return [];
    const pageRelative = [...readFileSync(path, 'utf8').matchAll(PAGE_ADDRESS)]
      .map((match) => match[2])
      .filter(isPageRelative);
    return pageRelative.length === 0
      ? []
      : [{ page, count: pageRelative.length, example: pageRelative[0] }];
  });
}

export function findForbiddenBundlePaths(paths) {
  return FORBIDDEN_BUNDLE_PATHS.flatMap(({ pattern, reason, remedy }) => {
    const hits = paths.filter((p) => pattern.test(p));
    return hits.length === 0 ? [] : [{ reason, remedy, count: hits.length, example: hits[0] }];
  });
}

const NATIVE_CONFIG_LOCATIONS = [
  [
    'app.asar.unpacked/node_modules/@inkeep/openknowledge-native-config',
    "the workspace consumers' native-config addon, unpacked",
  ],
  [
    'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/native',
    "the main process's native-config addon, unpacked",
  ],
  ['cli/dist/native', "the bundled CLI's native-config addon"],
  [
    'cli/node_modules/@inkeep/openknowledge-native-config',
    "the bundled CLI's native-config package addon",
  ],
];

function nativeConfigBinaries({ electronPlatformName: platform, arch }) {
  const cpu = BUILDER_ARCH_NAMES[arch];
  const suffix = { darwin: '', linux: '-gnu', win32: '-msvc' };
  const cpus = platform === 'darwin' && cpu === 'universal' ? ['x64', 'arm64'] : [cpu];
  if (
    !Object.hasOwn(suffix, platform) ||
    !cpus.every((name) => name === 'arm64' || name === 'x64')
  ) {
    throw new Error(
      `[afterPack] unsupported native-config target platform=${platform} arch=${arch}`,
    );
  }
  return cpus.map((name) => `native-config.${platform}-${name}${suffix[platform]}.node`);
}

function missingRequiredPaths(paths, context) {
  const missing = REQUIRED_BUNDLE_PATHS.filter(
    ({ pattern }) => !paths.some((p) => pattern.test(p)),
  );
  for (const binary of nativeConfigBinaries(context)) {
    for (const [dir, reason] of NATIVE_CONFIG_LOCATIONS) {
      const path = `${dir}/${binary}`;
      if (!paths.includes(path)) missing.push({ reason: `${reason} at Resources/${path}` });
    }
  }
  return missing;
}

export function findMissingBundlePaths(paths, context) {
  return missingRequiredPaths(paths, context).map(({ reason }) => reason);
}

function walk(dir, root, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, root, out);
    else out.push(relative(root, abs).split(sep).join('/'));
  }
  return out;
}

function listBundlePaths(resourcesDir) {
  const asarPath = join(resourcesDir, 'app.asar');
  const onDisk = walk(resourcesDir, resourcesDir, []).filter((p) => p !== 'app.asar');
  const inAsar = existsSync(asarPath)
    ? listAsarHeaderPaths(readAsarHeader(asarPath)).map((p) => `app.asar/${p}`)
    : [];
  return [...onDisk, ...inAsar];
}

function withRemedy(line, remedy) {
  return remedy === undefined ? line : `${line}\n    ${remedy}`;
}

export function assertPackagedBundle(resourcesDir, context) {
  const paths = listBundlePaths(resourcesDir);
  const forbidden = findForbiddenBundlePaths(paths);
  const missing = missingRequiredPaths(paths, context);
  const relativeBase = findRelativePageAddresses(resourcesDir);
  const problems = [
    ...forbidden.map((v) =>
      withRemedy(
        `  - carries ${v.reason}: ${v.count} path(s), e.g. Resources/${v.example}`,
        v.remedy,
      ),
    ),
    ...missing.map((v) => withRemedy(`  - lacks ${v.reason}`, v.remedy)),
    ...relativeBase.map((v) =>
      withRemedy(
        `  - carries an app bundle built with a relative base: Resources/${v.page} names ${v.count} asset address(es) relative to the page, e.g. ${v.example}`,
        BUILD_REMEDY,
      ),
    ),
  ];
  if (problems.length === 0) return;
  const layoutProblem = [...missing, ...forbidden].some((v) => v.remedy === undefined);
  const scope =
    relativeBase.length > 0 || [...missing, ...forbidden].some((v) => v.remedy !== undefined)
      ? ' for each entry above that has no remedy of its own'
      : '';
  const layoutRemedy = layoutProblem
    ? `\nFix the \`files\` / \`extraResources\` / \`asarUnpack\` rules in electron-builder.yml${scope}.`
    : '';
  throw new Error(
    `[afterPack] the packaged app's Resources/ does not have the layout its processes and About panel expect:\n${problems.join('\n')}${layoutRemedy}`,
  );
}
