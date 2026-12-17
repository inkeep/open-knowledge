import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { parse } from 'yaml';

const builder = createRequire(import.meta.resolve('electron-builder/cli.js'));
const { getFileMatchers, getMainFileMatchers } = builder('app-builder-lib/out/fileMatcher.js');
const { doMergeConfigs } = builder('app-builder-lib/out/util/config/config.js');
const config = doMergeConfigs([parse(readFileSync('.variant-build/electron-builder.yml', 'utf8'))]);
const projectDir = process.cwd();
const outDir = join(projectDir, config.directories.output);
const resources = join(outDir, 'resources');
const platform = config[process.argv[2]];
const macroExpander = (value) => value.replaceAll(/\$\{arch\}/g, process.arch);
const options = {
  defaultSrc: projectDir,
  globalOutDir: outDir,
  customBuildOptions: platform,
  macroExpander,
};
const info = {
  config,
  projectDir,
  buildResourcesDir: config.directories.buildResources,
  debugLogger: { isEnabled: false },
};
const main = getMainFileMatchers(
  projectDir,
  join(resources, 'app'),
  macroExpander,
  platform,
  { info },
  outDir,
  false,
);
const extraResources = getFileMatchers(config, 'extraResources', resources, options);
const extraFiles = getFileMatchers(config, 'extraFiles', outDir, options) ?? [];
const exclusions = [];
for (const matcher of [...extraResources, ...extraFiles]) {
  matcher.computeParsedPatterns(exclusions, projectDir);
}

const manifest = join(projectDir, 'out/main/desktop-build.json');
const files = [manifest, join(projectDir, 'out/main/index.js')];
function selectedFiles() {
  const filters = main.map((matcher) => matcher.createFilter());
  return files.map((file) => filters.some((filter) => filter(file, statSync(file))));
}
const filesOnly = selectedFiles();
for (const matcher of main) matcher.excludePatterns = exclusions;
process.stdout.write(
  JSON.stringify({
    filesOnly,
    filesWithExclusions: selectedFiles(),
    manifestSources: extraResources
      .filter((matcher) => matcher.to === join(resources, 'desktop-build.json'))
      .map((matcher) => relative(projectDir, matcher.from)),
    overlapsManifest: extraResources.some((matcher) => matcher.from === manifest),
  }),
);
