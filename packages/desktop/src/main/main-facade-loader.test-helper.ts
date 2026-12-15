import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

export interface MainImportEntry {
  readonly spec: string;
  readonly names: readonly [string, string][];
}

export function createRecursiveProxy(): () => void {
  function importFacade() {}
  const proxy: () => void = new Proxy(importFacade, {
    get(_t, p) {
      if (p === 'then') return undefined;
      if (p === Symbol.iterator) return function* () {};
      if (p === Symbol.toPrimitive) return () => '';
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy;
    },
  });
  return proxy;
}

export async function parseMainImports(indexPath: string): Promise<MainImportEntry[]> {
  const ts = (await import('typescript')).default;
  const source = ts.createSourceFile(
    indexPath,
    readFileSync(indexPath, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const entries: MainImportEntry[] = [];
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause ||
      statement.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword
    )
      continue;
    const spec = (statement.moduleSpecifier as import('typescript').StringLiteral).text;
    const clause = statement.importClause;
    const names: [string, string][] = [];
    if (clause.name) names.push(['default', clause.name.text]);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) names.push([el.propertyName?.text ?? el.name.text, el.name.text]);
      }
    }
    entries.push({ spec, names });
  }
  return entries;
}

export function registerMainImportFacades(options: {
  readonly indexPath: string;
  readonly scheme: string;
  readonly globalKey: string;
  readonly facades: Map<string, Record<string, unknown>>;
}) {
  const indexUrl = pathToFileURL(options.indexPath).href;
  const prefix = `${options.scheme}:`;
  (globalThis as Record<string, unknown>)[options.globalKey] = options.facades;
  return registerHooks({
    resolve(spec, context, next) {
      if (context.parentURL === indexUrl && options.facades.has(spec))
        return { url: `${prefix}${encodeURIComponent(spec)}`, shortCircuit: true };
      return next(spec, context);
    },
    load(url, context, next) {
      if (url.startsWith(prefix)) {
        const spec = decodeURIComponent(url.slice(prefix.length));
        const vals = options.facades.get(spec) as Record<string, unknown>;
        const body = Object.keys(vals)
          .map(
            (name, i) =>
              `const v${i}=globalThis[${JSON.stringify(options.globalKey)}].get(${JSON.stringify(spec)})[${JSON.stringify(name)}]; export { v${i} as ${name} };`,
          )
          .join('\n');
        return { format: 'module', source: body, shortCircuit: true };
      }
      return next(url, context);
    },
  });
}
