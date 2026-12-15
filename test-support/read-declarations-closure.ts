import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type {
  CompilerOptions,
  CreateSourceFileOptions,
  Diagnostic,
  ParseConfigHost,
  ScriptTarget,
  SourceFile,
} from 'typescript';

type TypeScript = typeof import('typescript');

const IN_NODE_MODULES = /(^|[\\/])node_modules([\\/]|$)/;
const UNKNOWN_COMPILER_OPTION_DIAGNOSTICS: readonly number[] = [5023, 5025];
const NO_INPUTS_FOUND_DIAGNOSTIC = 18003;

let typescript: TypeScript | null = null;

function loadTypeScript(): TypeScript {
  typescript ??= createRequire(import.meta.url)('typescript') as TypeScript;
  return typescript;
}

function treePath(okRoot: string, path: string): string | null {
  const within = relative(okRoot, path);
  if (within === '' || within.startsWith('..') || isAbsolute(within)) return null;
  return within.split(sep).join('/');
}

function fixedOptions(ts: TypeScript): CompilerOptions {
  return {
    allowArbitraryExtensions: true,
    allowImportingTsExtensions: true,
    allowJs: true,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noLib: true,
    preserveSymlinks: true,
    resolveJsonModule: true,
    types: [],
  };
}

type Reads = {
  readonly fileExists: (file: string) => boolean;
  readonly directoryExists: (directory: string) => boolean;
  readonly readFile: (file: string) => string | undefined;
  readonly realpath: ((path: string) => string) | undefined;
};

function memoized<Value>(read: (key: string) => Value): (key: string) => Value {
  const seen = new Map<string, { readonly value: Value }>();
  return (key) => {
    const hit = seen.get(key);
    if (hit !== undefined) return hit.value;
    const value = read(key);
    seen.set(key, { value });
    return value;
  };
}

function sharedReads(ts: TypeScript): Reads {
  const { realpath } = ts.sys;
  return {
    fileExists: memoized((file) => ts.sys.fileExists(file)),
    directoryExists: memoized((directory) => ts.sys.directoryExists(directory)),
    readFile: memoized((file) => ts.sys.readFile(file)),
    realpath: realpath === undefined ? undefined : memoized((path) => realpath(path)),
  };
}

function unreadableConfig(
  ts: TypeScript,
  okRoot: string,
  config: string,
  diagnostics: readonly Diagnostic[],
): Error {
  const messages = diagnostics.map((diagnostic) =>
    ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  );
  return new Error(
    `TypeScript could not read the path mapping of ${treePath(okRoot, config)}: ${messages.join('; ')}`,
  );
}

function pathMapping(
  ts: TypeScript,
  okRoot: string,
  config: string,
  reads: Reads,
): CompilerOptions {
  const read = ts.readConfigFile(config, reads.readFile);
  if (read.error !== undefined) throw unreadableConfig(ts, okRoot, config, [read.error]);
  const host: ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: reads.fileExists,
    readFile: reads.readFile,
    readDirectory: () => [],
  };
  const { options, errors } = ts.parseJsonConfigFileContent(
    read.config,
    host,
    dirname(config),
    undefined,
    config,
  );
  const fatal = errors.filter(
    (diagnostic) =>
      diagnostic.code !== NO_INPUTS_FOUND_DIAGNOSTIC &&
      !UNKNOWN_COMPILER_OPTION_DIAGNOSTICS.includes(diagnostic.code),
  );
  if (fatal.length > 0) throw unreadableConfig(ts, okRoot, config, fatal);
  return { paths: options.paths, pathsBasePath: options.pathsBasePath };
}

function sourceKey(
  file: string,
  languageVersionOrOptions: ScriptTarget | CreateSourceFileOptions,
): string {
  if (typeof languageVersionOrOptions !== 'object') return `${file}\0${languageVersionOrOptions}`;
  const { languageVersion, impliedNodeFormat, jsDocParsingMode } = languageVersionOrOptions;
  return `${file}\0${languageVersion}\0${impliedNodeFormat}\0${jsDocParsingMode}`;
}

type ImportSession = {
  readonly ts: TypeScript;
  readonly reads: Reads;
  readonly configs: Map<string, string | undefined>;
  readonly mappings: Map<string, CompilerOptions>;
  readonly sources: Map<string, { readonly source: SourceFile | undefined }>;
};

function governingConfig(
  session: ImportSession,
  okRoot: string,
  rootFile: string,
): string | undefined {
  const directory = dirname(rootFile);
  if (!session.configs.has(directory)) {
    session.configs.set(
      directory,
      session.ts.findConfigFile(
        directory,
        (file) => treePath(okRoot, file) !== null && session.reads.fileExists(file),
      ),
    );
  }
  return session.configs.get(directory);
}

function optionsFor(
  session: ImportSession,
  okRoot: string,
  config: string | undefined,
): CompilerOptions {
  const { ts } = session;
  if (config === undefined) return fixedOptions(ts);
  let mapping = session.mappings.get(config);
  if (mapping === undefined) {
    mapping = pathMapping(ts, okRoot, config, session.reads);
    session.mappings.set(config, mapping);
  }
  return { ...fixedOptions(ts), ...mapping };
}

function programFiles(
  session: ImportSession,
  okRoot: string,
  rootNames: readonly string[],
  options: CompilerOptions,
): string[] {
  const { ts, reads, sources } = session;
  const host = ts.createCompilerHost(options);
  host.fileExists = reads.fileExists;
  host.directoryExists = reads.directoryExists;
  host.readFile = reads.readFile;
  host.realpath = reads.realpath;
  const readSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (file, languageVersionOrOptions, ...rest) => {
    if (IN_NODE_MODULES.test(file)) return undefined;
    const key = sourceKey(file, languageVersionOrOptions);
    const parsed = sources.get(key);
    if (parsed !== undefined) return parsed.source;
    const source = readSourceFile(file, languageVersionOrOptions, ...rest);
    sources.set(key, { source });
    return source;
  };
  const files: string[] = [];
  for (const source of ts.createProgram({ rootNames, options, host }).getSourceFiles()) {
    if (IN_NODE_MODULES.test(source.fileName)) continue;
    const within = treePath(okRoot, source.fileName);
    if (within !== null) files.push(within);
  }
  return files;
}

function importClosure(okRoot: string): (roots: readonly string[]) => string[] {
  let session: ImportSession | null = null;
  return (roots) => {
    if (roots.length === 0) return [];
    if (session === null) {
      const ts = loadTypeScript();
      session = {
        ts,
        reads: sharedReads(ts),
        configs: new Map(),
        mappings: new Map(),
        sources: new Map(),
      };
    }
    const byConfig = new Map<string | undefined, string[]>();
    for (const root of roots) {
      const rootFile = join(okRoot, root);
      const config = governingConfig(session, okRoot, rootFile);
      byConfig.set(config, [...(byConfig.get(config) ?? []), rootFile]);
    }
    const files = new Set<string>();
    for (const [config, rootNames] of byConfig) {
      const options = optionsFor(session, okRoot, config);
      for (const file of programFiles(session, okRoot, rootNames, options)) files.add(file);
    }
    return [...files].sort();
  };
}

export function deriveReadClosure(okRoot: string, roots: readonly string[]): string[] {
  return importClosure(okRoot)(roots);
}

export type ReadClosures = (roots: readonly string[]) => string[];

export function readClosures(
  okRoot: string,
  listed: ReadonlySet<string>,
  rootPaths: (root: string) => readonly string[],
): ReadClosures {
  const closure = importClosure(okRoot);
  return (roots) => {
    const files: string[] = [];
    for (const root of roots) {
      const matched = rootPaths(root);
      if (matched.length === 0) {
        throw new Error(`the root glob ${JSON.stringify(root)} matches no file in this tree`);
      }
      files.push(...matched);
    }
    const matchedFiles = [...new Set(files)].sort();
    const imported = closure(matchedFiles).filter((path) => listed.has(path));
    return [...new Set([...matchedFiles, ...imported])].sort();
  };
}

export function derivedReads(
  okRoot: string,
  roots: readonly string[],
  listed: ReadonlySet<string>,
  matches: (glob: string, path: string) => boolean,
): string[] {
  return readClosures(okRoot, listed, (root) => [...listed].filter((path) => matches(root, path)))(
    roots,
  );
}
