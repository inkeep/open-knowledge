import {
  Node,
  type ParameterDeclaration,
  type SourceFile,
  SyntaxKind,
  type TypeNode,
  type VariableDeclaration,
  VariableDeclarationKind,
} from 'ts-morph';

interface SourceSite {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export type ApiLiteral =
  | {
      readonly kind: 'own-origin';
      readonly site: SourceSite;
      readonly paths: readonly string[];
      readonly prefixOnly: boolean;
    }
  | { readonly kind: 'foreign-origin'; readonly site: SourceSite; readonly host: string }
  | { readonly kind: 'unresolvable-route-name'; readonly site: SourceSite };

export interface ForeignApiOrigin {
  readonly reason: string;
  readonly paths: readonly string[];
  readonly files?: readonly string[];
}

const HOLE = '\uE000';
const EXPANSION_CAP = 16;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const PATH_STOP = /[^A-Za-z0-9_\-.~%*:@/\uE000]/;

type Reduced =
  | { readonly kind: 'path'; readonly path: string; readonly prefixOnly: boolean }
  | { readonly kind: 'foreign'; readonly host: string }
  | { readonly kind: 'unresolvable' }
  | { readonly kind: 'nothing' };

function startsWithApi(text: string): boolean {
  return text.startsWith('/api') && (text.length === 4 || '/?#'.includes(text.charAt(4)));
}

function reducePath(text: string): Reduced {
  const queryCut = text.search(/[?#]/);
  const beforeQuery = queryCut === -1 ? text : text.slice(0, queryCut);
  const stop = beforeQuery.search(PATH_STOP);
  const path = stop === -1 ? beforeQuery : beforeQuery.slice(0, stop);
  const segments = path.split('/').slice(2);
  const named: string[] = [];
  let prefixOnly = false;
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    if (segment === '' || (segment === '*' && last)) {
      prefixOnly = last;
      continue;
    }
    const hole = segment.indexOf(HOLE);
    if (hole === -1) {
      named.push(segment);
      continue;
    }
    if (hole > 0) {
      named.push(segment.slice(0, hole));
      prefixOnly = false;
      break;
    }
    if (named.length === 0) return { kind: 'unresolvable' };
    named.push(':param');
  }
  if (named.length === 0) return { kind: 'nothing' };
  return { kind: 'path', path: `/api/${named.join('/')}`, prefixOnly };
}

function reduceFolded(text: string): Reduced | undefined {
  if (startsWithApi(text)) return reducePath(text);
  if (text.startsWith(HOLE) && startsWithApi(text.slice(1))) return reducePath(text.slice(1));
  const scheme = SCHEME.exec(text);
  if (scheme === null) return undefined;
  const rest = text.slice(scheme[0].length);
  const hostEnd = rest.search(/[/?#]/);
  if (hostEnd === -1) return undefined;
  const after = rest.slice(hostEnd);
  if (!startsWithApi(after)) return undefined;
  const host = rest.slice(0, hostEnd);
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : (host.split(':')[0] ?? host);
  if (!hostname.includes(HOLE) && LOOPBACK_HOSTS.has(hostname)) return reducePath(after);
  return { kind: 'foreign', host: hostname.replaceAll(HOLE, '<hole>') };
}

function literalTypeValues(
  type: TypeNode | undefined,
  sourceFile: SourceFile,
  depth = 0,
): readonly string[] | undefined {
  if (type === undefined || depth > 4) return undefined;
  if (Node.isLiteralTypeNode(type)) {
    const literal = type.getLiteral();
    return Node.isStringLiteral(literal) ? [literal.getLiteralText()] : undefined;
  }
  if (Node.isParenthesizedTypeNode(type)) {
    return literalTypeValues(type.getTypeNode(), sourceFile, depth + 1);
  }
  if (Node.isUnionTypeNode(type)) {
    const values: string[] = [];
    for (const member of type.getTypeNodes()) {
      const memberValues = literalTypeValues(member, sourceFile, depth + 1);
      if (memberValues === undefined) return undefined;
      values.push(...memberValues);
    }
    return values;
  }
  if (Node.isTypeReference(type) && type.getTypeArguments().length === 0) {
    const alias = sourceFile.getTypeAlias(type.getTypeName().getText());
    return literalTypeValues(alias?.getTypeNode(), sourceFile, depth + 1);
  }
  return undefined;
}

function resolveBinding(identifier: Node): ParameterDeclaration | VariableDeclaration | undefined {
  const name = identifier.getText();
  for (const scope of identifier.getAncestors()) {
    if (Node.isParametered(scope)) {
      const parameter = scope.getParameters().find((candidate) => candidate.getName() === name);
      if (parameter !== undefined) return parameter;
    }
    if (Node.isStatemented(scope)) {
      for (const statement of scope.getVariableStatements()) {
        if (statement.getDeclarationKind() !== VariableDeclarationKind.Const) continue;
        const declaration = statement
          .getDeclarations()
          .find(
            (candidate) =>
              Node.isIdentifier(candidate.getNameNode()) && candidate.getName() === name,
          );
        if (declaration !== undefined) return declaration;
      }
    }
  }
  return undefined;
}

function bindingValues(identifier: Node): readonly string[] | undefined {
  const binding = resolveBinding(identifier);
  if (binding === undefined) return undefined;
  const typed = literalTypeValues(binding.getTypeNode(), identifier.getSourceFile());
  if (typed !== undefined || Node.isParameterDeclaration(binding)) return typed;
  const initializer = binding.getInitializer();
  return initializer === undefined ? undefined : expressionValues(initializer);
}

function expressionValues(expression: Node): readonly string[] | undefined {
  if (Node.isStringLiteral(expression) || Node.isNoSubstitutionTemplateLiteral(expression)) {
    return [expression.getLiteralText()];
  }
  if (
    Node.isParenthesizedExpression(expression) ||
    Node.isAsExpression(expression) ||
    Node.isSatisfiesExpression(expression)
  ) {
    return expressionValues(expression.getExpression());
  }
  if (Node.isConditionalExpression(expression)) {
    const whenTrue = expressionValues(expression.getWhenTrue());
    const whenFalse = expressionValues(expression.getWhenFalse());
    return whenTrue === undefined || whenFalse === undefined
      ? undefined
      : [...whenTrue, ...whenFalse];
  }
  if (Node.isIdentifier(expression)) return bindingValues(expression);
  return undefined;
}

function foldedVariants(literal: Node): readonly string[] {
  if (Node.isStringLiteral(literal) || Node.isNoSubstitutionTemplateLiteral(literal)) {
    return [literal.getLiteralText()];
  }
  if (!Node.isTemplateExpression(literal)) return [];
  let variants = [literal.getHead().getLiteralText()];
  for (const span of literal.getTemplateSpans()) {
    const values = expressionValues(span.getExpression());
    const tail = span.getLiteral().getLiteralText();
    if (values === undefined || variants.length * values.length > EXPANSION_CAP) {
      variants = variants.map((variant) => `${variant}${HOLE}${tail}`);
    } else {
      variants = variants.flatMap((variant) => values.map((value) => `${variant}${value}${tail}`));
    }
  }
  return variants;
}

function isTypePosition(node: Node): boolean {
  return node.getAncestors().some((ancestor) => Node.isTypeNode(ancestor));
}

function siteOf(file: string, node: Node): SourceSite {
  return { file, line: node.getStartLineNumber(), text: node.getText() };
}

function literalsFromReduced(site: SourceSite, reduced: readonly Reduced[]): ApiLiteral[] {
  if (reduced.some((entry) => entry.kind === 'unresolvable')) {
    return [{ kind: 'unresolvable-route-name', site }];
  }
  const literals: ApiLiteral[] = [];
  for (const prefixOnly of [false, true]) {
    const paths = [
      ...new Set(
        reduced.flatMap((entry) =>
          entry.kind === 'path' && entry.prefixOnly === prefixOnly ? [entry.path] : [],
        ),
      ),
    ];
    if (paths.length > 0) literals.push({ kind: 'own-origin', site, paths, prefixOnly });
  }
  for (const host of new Set(
    reduced.flatMap((entry) => (entry.kind === 'foreign' ? [entry.host] : [])),
  )) {
    literals.push({ kind: 'foreign-origin', site, host });
  }
  return literals;
}

function reducedCandidate(node: Node): readonly Reduced[] {
  if (
    !node.isKind(SyntaxKind.StringLiteral) &&
    !node.isKind(SyntaxKind.NoSubstitutionTemplateLiteral) &&
    !node.isKind(SyntaxKind.TemplateExpression)
  ) {
    return [];
  }
  if (!node.getText().includes('api') || isTypePosition(node)) return [];
  return foldedVariants(node).flatMap((variant) => reduceFolded(variant) ?? []);
}

function forEachApiCandidate(
  sourceFile: SourceFile,
  visit: (node: Node, reduced: readonly Reduced[]) => void,
): void {
  sourceFile.forEachDescendant((node) => {
    const reduced = reducedCandidate(node);
    if (reduced.length > 0) visit(node, reduced);
  });
}

export function extractApiLiteralSites(
  sourceFile: SourceFile,
  file: string,
): readonly { readonly node: Node; readonly literals: readonly ApiLiteral[] }[] {
  const sites: { readonly node: Node; readonly literals: readonly ApiLiteral[] }[] = [];
  forEachApiCandidate(sourceFile, (node, reduced) => {
    sites.push({ node, literals: literalsFromReduced(siteOf(file, node), reduced) });
  });
  return sites;
}

export function extractApiLiterals(sourceFile: SourceFile, file: string): readonly ApiLiteral[] {
  return extractApiLiteralSites(sourceFile, file).flatMap(({ literals }) => literals);
}

export function countApiLiteralSites(sourceFile: SourceFile): number {
  let count = 0;
  forEachApiCandidate(sourceFile, () => {
    count += 1;
  });
  return count;
}

const DOCS_API_TOKEN = /(?<![A-Za-z0-9.:/_-])\/api(?:\/[A-Za-z0-9_\-.~%*:<>{}]*)*/g;
const DOCS_PARAMETER = /^(?:<[^<>]+>|\{[^{}]+\}|:[A-Za-z_][\w-]*)$/;

export function extractDocsApiPaths(file: string, markdown: string): readonly ApiLiteral[] {
  const literals: ApiLiteral[] = [];
  for (const match of markdown.matchAll(DOCS_API_TOKEN)) {
    const token = match[0].replace(/[.:]+$/, '');
    const segments = token.split('/').slice(2);
    const prefixOnly = segments.at(-1) === '' || segments.at(-1) === '*';
    const named = segments
      .filter(
        (segment, index) => !(index === segments.length - 1 && (segment === '' || segment === '*')),
      )
      .map((segment) => (DOCS_PARAMETER.test(segment) ? ':param' : segment));
    if (named.length === 0 || named.includes('')) continue;
    const site = { file, line: markdown.slice(0, match.index).split('\n').length, text: token };
    literals.push(
      named[0] === ':param'
        ? { kind: 'unresolvable-route-name', site }
        : { kind: 'own-origin', site, paths: [`/api/${named.join('/')}`], prefixOnly },
    );
  }
  return literals;
}

function splitPath(path: string): readonly string[] {
  return path.split('/').slice(1);
}

function segmentMatches(left: string, right: string): boolean {
  return left === right || left.startsWith(':') || right.startsWith(':');
}

function prefixMatches(prefix: readonly string[], full: readonly string[]): boolean {
  return (
    prefix.length <= full.length &&
    prefix.every((segment, index) => segmentMatches(segment, full[index] ?? ''))
  );
}

export function pathNamesEntry(path: string, prefixOnly: boolean, entry: string): boolean {
  const pathSegments = splitPath(path);
  const starred = entry.endsWith('/*');
  const entrySegments = splitPath(starred ? entry.slice(0, -2) : entry);
  if (prefixOnly) {
    return (
      (prefixMatches(pathSegments, entrySegments) &&
        (starred || entrySegments.length > pathSegments.length)) ||
      (starred && prefixMatches(entrySegments, pathSegments))
    );
  }
  if (starred) return prefixMatches(entrySegments, pathSegments);
  return pathSegments.length === entrySegments.length && prefixMatches(pathSegments, entrySegments);
}

export function foreignApiEntries(foreign: Readonly<Record<string, ForeignApiOrigin>>): readonly {
  readonly key: string;
  readonly host: string;
  readonly path: string;
  readonly files: readonly string[] | undefined;
}[] {
  return Object.entries(foreign).flatMap(([host, origin]) =>
    origin.paths.map((path) => ({ key: `${host}: ${path}`, host, path, files: origin.files })),
  );
}

interface UnnamedApiPath {
  readonly site: SourceSite;
  readonly path: string;
  readonly prefixOnly: boolean;
}

export interface ApiCallerComparison {
  readonly unnamed: readonly UnnamedApiPath[];
  readonly unresolvable: readonly SourceSite[];
  readonly ownHits: number;
  readonly foreignHits: ReadonlyMap<string, number>;
}

export function compareApiLiterals(
  literals: readonly ApiLiteral[],
  known: readonly string[],
  foreign: Readonly<Record<string, ForeignApiOrigin>>,
): ApiCallerComparison {
  const unnamed: UnnamedApiPath[] = [];
  const unresolvable: SourceSite[] = [];
  const foreignHits = new Map<string, number>();
  const foreignEntries = foreignApiEntries(foreign);
  let ownHits = 0;
  for (const literal of literals) {
    if (literal.kind === 'unresolvable-route-name') {
      unresolvable.push(literal.site);
      continue;
    }
    if (literal.kind === 'foreign-origin') continue;
    for (const path of literal.paths) {
      if (known.some((entry) => pathNamesEntry(path, literal.prefixOnly, entry))) {
        ownHits += 1;
        continue;
      }
      const entry = foreignEntries.find(
        (candidate) =>
          (candidate.files === undefined || candidate.files.includes(literal.site.file)) &&
          pathNamesEntry(path, literal.prefixOnly, candidate.path),
      );
      if (entry === undefined) {
        unnamed.push({ site: literal.site, path, prefixOnly: literal.prefixOnly });
      } else {
        foreignHits.set(entry.key, (foreignHits.get(entry.key) ?? 0) + 1);
      }
    }
  }
  return { unnamed, unresolvable, ownHits, foreignHits };
}
