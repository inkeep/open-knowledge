import {
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';
import { MERMAID_CONVERTER_PACKAGE } from '../packages/app/vite.mermaid-converter.ts';
import { routeTreeConfig } from '../packages/app/vite.routes.ts';
import { SHIKI_SHIMS } from '../packages/app/vite.shiki-shims.ts';
import { rendererSourceDirectory, rendererSourceFile } from './browser-renderer-source.ts';

const OUTPUT = 'tests/foundation/browser-renderer-includes.generated.ts';
const REGENERATE = 'node scripts/check-browser-optimizer-includes.mjs --write';

const TRANSFORMED_IMPORTS = new Set([
  ...Object.keys(SHIKI_SHIMS),
  MERMAID_CONVERTER_PACKAGE,
  '@lingui/core/macro',
  '@lingui/react/macro',
  '@opentelemetry/api',
  '@fontsource-variable/inter',
  '@fontsource-variable/jetbrains-mono',
  'vitest/browser',
  '@vitest/browser/utils',
  '@vitest/browser/context',
  '@vitest/browser/locators',
  '@vitest/browser/client',
  'msw',
  'msw/browser',
]);
const NON_PACKAGE_REQUEST = /^(?:[./#]|@\/|[\w+.-]+:)|[?#]/;
const ASSET_REQUEST =
  /\.(?:css|less|s[ac]ss|styl|json|wasm|svg|png|jpe?g|gif|webp|woff2?|ttf|otf)$/i;
const dependencies = z.record(z.string(), z.string()).optional();
const manifest = z.object({
  dependencies,
  devDependencies: dependencies,
  optionalDependencies: dependencies,
  peerDependencies: dependencies,
});
const IN_NODE_MODULES = /(?:^|[\\/])node_modules(?:[\\/]|$)/;

function sourceFiles(directory: string, src = directory): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return rendererSourceDirectory(entry.name, directory === src) ? sourceFiles(path, src) : [];
    }
    return entry.isFile() && rendererSourceFile(entry.name) ? [path] : [];
  });
}

function moduleSpecifier(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
    const bindings = clause?.namedBindings;
    if (
      !clause?.name &&
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length &&
      bindings.elements.every((item) => item.isTypeOnly)
    )
      return;
    return node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    if (
      node.isTypeOnly ||
      (clause &&
        ts.isNamedExports(clause) &&
        clause.elements.length &&
        clause.elements.every((item) => item.isTypeOnly))
    )
      return;
    return node.moduleSpecifier;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    let argument = node.arguments[0];
    while (
      argument &&
      (ts.isParenthesizedExpression(argument) ||
        ts.isAssertionExpression(argument) ||
        ts.isSatisfiesExpression(argument) ||
        ts.isNonNullExpression(argument))
    ) {
      argument = argument.expression;
    }
    return argument;
  }
}

function rendererInventory(app: string, linked: ReadonlySet<string>) {
  const { generatedRouteTree } = routeTreeConfig(app);
  const files = sourceFiles(join(app, 'src'))
    .filter((file) => file !== generatedRouteTree)
    .sort();
  const program = ts.createProgram(files, {
    noResolve: true,
    noLib: true,
    types: [],
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
  });
  const [problem] = program.getSyntacticDiagnostics();
  if (problem) {
    const { line, character } = problem.file.getLineAndCharacterOfPosition(problem.start);
    const diagnostic = ts.flattenDiagnosticMessageText(problem.messageText, '\n');
    throw new Error(`${problem.file.fileName}:${line + 1}:${character + 1}: ${diagnostic}`);
  }
  const entries = new Map<string, string>();
  const printer = ts.createPrinter();
  for (const path of files) {
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`Cannot read ${path}`);
    const visit = (node: ts.Node) => {
      if (
        ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)
      )
        return;
      const specifier = moduleSpecifier(node);
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const id = specifier.text;
        const name = id
          .split('/')
          .slice(0, id.startsWith('@') ? 2 : 1)
          .join('/');
        if (
          !NON_PACKAGE_REQUEST.test(id) &&
          !ASSET_REQUEST.test(id) &&
          !linked.has(name) &&
          !isBuiltin(id) &&
          !TRANSFORMED_IMPORTS.has(id)
        ) {
          const literal = printer.printNode(
            ts.EmitHint.Expression,
            ts.factory.createStringLiteral(id, true),
            file,
          );
          entries.set(`  ${literal},`, relative(app, path));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  if (!entries.size)
    throw new Error(
      `No external renderer IDs found in ${files.length} files under ${join(app, 'src')}`,
    );
  return { entries, files };
}

export function updateBrowserRendererIncludes(app: string, write: boolean) {
  const manifestPath = join(app, 'package.json');
  const pkg = manifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const appDirectory = resolve(app);
  const linked = new Set<string>();
  const declarations = Object.values(pkg).flatMap((section) => Object.entries(section ?? {}));
  for (const [name, spec] of declarations) {
    const packageDirectory = ts.findConfigFile(
      appDirectory,
      (candidate) => statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true,
      `node_modules/${name}`,
    );
    const isSource = packageDirectory
      ? !IN_NODE_MODULES.test(realpathSync(packageDirectory))
      : /^(?:workspace|link):/.test(spec);
    if (isSource) linked.add(name);
  }
  const { entries, files } = rendererInventory(app, linked);
  const expected = [
    'export const BROWSER_RENDERER_INCLUDES = [',
    ...[...entries.keys()].sort(),
    '] as const;',
    '',
  ].join('\n');
  const output = join(app, OUTPUT);
  const counts = `${files.length} files walked, ${entries.size} IDs derived`;
  if (write) {
    using temp = mkdtempDisposableSync(join(dirname(output), '.renderer-includes-'));
    const staged = join(temp.path, 'includes.ts');
    writeFileSync(staged, expected);
    renameSync(staged, output);
  } else {
    let actual: Buffer;
    try {
      actual = readFileSync(output);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return {
          status: 1,
          message: `${OUTPUT} is missing. Run ${REGENERATE} from the workspace root.`,
        };
      }
      throw error;
    }
    if (
      !actual.equals(Buffer.from(expected)) &&
      !actual.equals(Buffer.from(expected.replaceAll('\n', '\r\n')))
    ) {
      const oldLines = new Set(actual.toString('utf8').replaceAll('\r', '').split('\n'));
      const differences = [
        ...[...entries]
          .filter(([line]) => !oldLines.has(line))
          .map(([line, site]) => `Missing ${line.trim()} from ${site}`),
        ...[...oldLines]
          .filter((line) => line.startsWith('  ') && !entries.has(line))
          .map((line) => `Extra ${line.trim()}`),
      ];
      return {
        status: 1,
        message: [
          `${OUTPUT} is stale (${counts}).`,
          ...differences,
          `Run ${REGENERATE} from the workspace root and commit the generated change.`,
        ].join('\n'),
      };
    }
  }
  return { status: 0, message: `Browser renderer includes: ${counts}.` };
}
