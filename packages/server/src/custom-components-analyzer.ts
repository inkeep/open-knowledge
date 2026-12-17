import { resolve } from 'node:path';
import {
  CUSTOM_COMPONENT_MANIFEST_VERSION,
  type CustomComponentDiagnostic,
  type CustomComponentJsonValue,
  type CustomComponentManifest,
  type CustomComponentManifestEntry,
  createRegistry,
  type DefaultComponentOverride,
  MarkdownManager,
  type PropDef,
  type PropHideRule,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import {
  DefaultComponentOverrideSchema,
  SerializablePropDefSchema,
} from '@inkeep/openknowledge-core/schemas/custom-components';
import type { JSONContent } from '@tiptap/core';
import {
  type ArrayLiteralExpression,
  type ElementAccessExpression,
  type Expression,
  type JSDoc,
  type Node as MorphNode,
  type Symbol as MorphSymbol,
  Node,
  type ObjectLiteralExpression,
  Project,
  type PropertyAccessExpression,
  type PropertyAssignment,
  type ResolutionHostFactory,
  type ShorthandPropertyAssignment,
  type SourceFile,
  SyntaxKind,
  type Type,
  ts,
} from 'ts-morph';
import { z } from 'zod';

type HideRules = Record<string, Record<string, PropHideRule>>;

export interface AnalyzedDefaultComponents {
  manifest: CustomComponentManifest;
  diagnostics: CustomComponentDiagnostic[];
  hideRules: HideRules;
}

const COMPONENT_MAP_EXPORT = 'defaultComponents';
const OVERRIDES_EXPORT = 'openKnowledge';
const STRAY_COMMENT_MESSAGE =
  'Comments in this file are TSDoc on a component, on a prop or on openKnowledge. Remove this comment.';
const COMPONENT_NAME = /^(?:[A-Z][A-Za-z0-9]*|[a-z]+)$/;
const COMPONENT_NAME_MESSAGE =
  'Default component names must be PascalCase or a lowercase HTML tag.';

function diagnostic(
  node: MorphNode,
  code: string,
  message: string,
  severity: CustomComponentDiagnostic['severity'] = 'error',
): CustomComponentDiagnostic {
  return {
    code,
    message,
    filePath: node.getSourceFile().getFilePath(),
    line: node.getSourceFile().getLineAndColumnAtPos(node.getStart()).line,
    severity,
  };
}

function unwrapExpression(expression: Expression): Expression {
  let current = expression;
  while (
    Node.isParenthesizedExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isSatisfiesExpression(current) ||
    Node.isTypeAssertion(current)
  ) {
    current = current.getExpression();
  }
  return current;
}

function declaredValue(symbol: MorphSymbol | undefined): Expression | undefined {
  const declaration = (symbol?.getAliasedSymbol() ?? symbol)
    ?.getDeclarations()
    .find((node) => Node.isVariableDeclaration(node) || Node.isExportAssignment(node));
  if (Node.isVariableDeclaration(declaration)) return declaration.getInitializer();
  if (Node.isExportAssignment(declaration)) return declaration.getExpression();
  return undefined;
}

function unquote(name: string): string {
  return name.replace(/^['"]|['"]$/g, '');
}

function mapMembers(
  expression: Expression | undefined,
  diagnostics: CustomComponentDiagnostic[],
  seen: ReadonlySet<MorphNode> = new Set(),
): MorphNode[] | undefined {
  if (!expression) return undefined;
  const value = unwrapExpression(expression);
  if (seen.has(value)) return undefined;
  const visited = new Set([...seen, value]);
  if (Node.isIdentifier(value)) {
    return mapMembers(declaredValue(value.getSymbol()), diagnostics, visited);
  }
  if (!Node.isObjectLiteralExpression(value)) return undefined;
  const members: MorphNode[] = [];
  for (const property of value.getProperties()) {
    if (!Node.isSpreadAssignment(property)) {
      members.push(property);
      continue;
    }
    const spread = mapMembers(property.getExpression(), diagnostics, visited);
    if (!spread) {
      diagnostics.push(
        diagnostic(
          property,
          'component-map-invalid',
          'Spread entries must resolve to a static object.',
        ),
      );
      continue;
    }
    members.push(...spread);
  }
  return members;
}

function humanize(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

const NOT_STATIC = Symbol('not static');

type StaticPath = readonly (string | number)[];

interface StaticIssue {
  path: StaticPath;
  node: MorphNode;
  kind: 'value' | 'spread' | 'name';
}

interface StaticMember {
  path: StaticPath;
  node: MorphNode;
  direct: boolean;
}

interface StaticEvaluation {
  value: CustomComponentJsonValue | undefined | typeof NOT_STATIC;
  issues: StaticIssue[];
  members: StaticMember[];
}

type JsonObject = Record<string, CustomComponentJsonValue>;

function isJsonObject(value: StaticEvaluation['value']): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function staticValue(value: CustomComponentJsonValue | undefined): StaticEvaluation {
  return { value, issues: [], members: [] };
}

function notStatic(node: MorphNode): StaticEvaluation {
  return { value: NOT_STATIC, issues: [{ path: [], node, kind: 'value' }], members: [] };
}

function fullyStatic(evaluation: StaticEvaluation): CustomComponentJsonValue | undefined {
  return evaluation.issues.length === 0 && evaluation.value !== NOT_STATIC
    ? evaluation.value
    : undefined;
}

function prefixed<Entry extends { path: StaticPath }>(
  entries: readonly Entry[],
  prefix: StaticPath,
): Entry[] {
  return entries.map((entry) => ({ ...entry, path: [...prefix, ...entry.path] }));
}

function within<Entry extends { path: StaticPath }>(
  entries: readonly Entry[],
  key: string,
): Entry[] {
  return entries
    .filter((entry) => entry.path[0] === key)
    .map((entry) => ({ ...entry, path: entry.path.slice(1) }));
}

function evaluateDeclared(
  symbol: MorphSymbol | undefined,
  node: MorphNode,
  seen: ReadonlySet<MorphNode>,
): StaticEvaluation {
  const initializer = declaredValue(symbol);
  if (!initializer || seen.has(initializer)) return notStatic(node);
  return evaluateStatic(initializer, new Set([...seen, initializer]));
}

function staticKey(
  expression: Expression | undefined,
  seen: ReadonlySet<MorphNode>,
): string | undefined {
  if (!expression) return undefined;
  const key = fullyStatic(evaluateStatic(expression, seen));
  return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
}

function memberName(name: MorphNode, seen: ReadonlySet<MorphNode>): string | undefined {
  if (Node.isComputedPropertyName(name)) return staticKey(name.getExpression(), seen);
  if (Node.isStringLiteral(name) || Node.isNoSubstitutionTemplateLiteral(name)) {
    return name.getLiteralValue();
  }
  if (Node.isNumericLiteral(name)) return String(name.getLiteralValue());
  return name.getText();
}

function evaluateAccess(
  access: PropertyAccessExpression | ElementAccessExpression,
  seen: ReadonlySet<MorphNode>,
): StaticEvaluation {
  const key = Node.isPropertyAccessExpression(access)
    ? access.getName()
    : staticKey(access.getArgumentExpression(), seen);
  if (key === undefined) return notStatic(access);
  const target = evaluateStatic(access.getExpression(), seen);
  if (Array.isArray(target.value) && target.issues.length === 0) {
    const item = target.value[Number(key)];
    return item === undefined || !/^\d+$/.test(key) ? notStatic(access) : staticValue(item);
  }
  if (!isJsonObject(target.value)) return notStatic(access);
  const issues = within(target.issues, key);
  if (!Object.hasOwn(target.value, key)) {
    return issues.length ? { value: NOT_STATIC, issues, members: [] } : notStatic(access);
  }
  return { value: target.value[key], issues, members: within(target.members, key) };
}

function evaluateArray(
  array: ArrayLiteralExpression,
  seen: ReadonlySet<MorphNode>,
): StaticEvaluation {
  const items: CustomComponentJsonValue[] = [];
  const issues: StaticIssue[] = [];
  for (const element of array.getElements()) {
    const path = [items.length];
    if (Node.isSpreadElement(element)) {
      const spread = fullyStatic(evaluateStatic(element.getExpression(), seen));
      if (Array.isArray(spread)) items.push(...spread);
      else issues.push({ path, node: element, kind: 'value' });
      continue;
    }
    const item = Node.isOmittedExpression(element)
      ? notStatic(element)
      : evaluateStatic(element, seen);
    const value = fullyStatic(item);
    if (value !== undefined) {
      items.push(value);
      continue;
    }
    issues.push(
      ...(item.issues.length
        ? prefixed(item.issues, path)
        : [{ path, node: element, kind: 'value' as const }]),
    );
  }
  return issues.length ? { value: NOT_STATIC, issues, members: [] } : staticValue(items);
}

function evaluateObject(
  object: ObjectLiteralExpression,
  seen: ReadonlySet<MorphNode>,
): StaticEvaluation {
  const value: JsonObject = {};
  const issues: StaticIssue[] = [];
  const members: StaticMember[] = [];
  for (const property of object.getProperties()) {
    if (Node.isSpreadAssignment(property)) {
      const spread = evaluateStatic(property.getExpression(), seen);
      if (!isJsonObject(spread.value)) {
        issues.push({ path: [], node: property, kind: 'spread' });
        continue;
      }
      Object.assign(value, spread.value);
      issues.push(...spread.issues);
      members.push(
        ...spread.members.map((member) =>
          member.path.length === 1 ? { ...member, direct: false } : member,
        ),
      );
      continue;
    }
    const name = property.getNameNode();
    const key = memberName(name, seen);
    if (key === undefined) {
      issues.push({ path: [], node: name, kind: 'name' });
      continue;
    }
    members.push({
      path: [key],
      node: property,
      direct: Node.isPropertyAssignment(property) && !Node.isComputedPropertyName(name),
    });
    const initializer = Node.isPropertyAssignment(property) ? property.getInitializer() : undefined;
    const member = initializer
      ? evaluateStatic(initializer, seen)
      : Node.isShorthandPropertyAssignment(property)
        ? evaluateDeclared(property.getValueSymbol(), name, seen)
        : notStatic(property);
    issues.push(...prefixed(member.issues, [key]));
    members.push(...prefixed(member.members, [key]));
    if (member.value === NOT_STATIC || member.value === undefined) delete value[key];
    else value[key] = member.value;
  }
  return { value, issues, members };
}

function evaluateStatic(
  expression: Expression,
  seen: ReadonlySet<MorphNode> = new Set(),
): StaticEvaluation {
  const value = unwrapExpression(expression);
  if (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value)) {
    return staticValue(value.getLiteralValue());
  }
  if (Node.isNumericLiteral(value)) return staticValue(value.getLiteralValue());
  if (value.getKind() === SyntaxKind.TrueKeyword) return staticValue(true);
  if (value.getKind() === SyntaxKind.FalseKeyword) return staticValue(false);
  if (value.getKind() === SyntaxKind.NullKeyword) return staticValue(null);
  if (Node.isPrefixUnaryExpression(value)) {
    const operator = value.getOperatorToken();
    const operand = fullyStatic(evaluateStatic(value.getOperand(), seen));
    if (typeof operand !== 'number') return notStatic(value);
    if (operator === SyntaxKind.MinusToken) return staticValue(-operand);
    if (operator === SyntaxKind.PlusToken) return staticValue(operand);
    return notStatic(value);
  }
  if (Node.isArrayLiteralExpression(value)) return evaluateArray(value, seen);
  if (Node.isObjectLiteralExpression(value)) return evaluateObject(value, seen);
  if (Node.isIdentifier(value)) {
    if (value.getText() === 'undefined') return staticValue(undefined);
    return evaluateDeclared(value.getSymbol(), value, seen);
  }
  if (Node.isPropertyAccessExpression(value) || Node.isElementAccessExpression(value)) {
    return evaluateAccess(value, seen);
  }
  return notStatic(value);
}

const ROOT_OVERRIDE_MESSAGE = 'openKnowledge must be a static object.';

type ReportOverride = (
  path: StaticPath,
  message: string,
  severity?: CustomComponentDiagnostic['severity'],
) => void;

interface ReadOverridesResult {
  overrides: Map<string, DefaultComponentOverride>;
  report: ReportOverride;
}

function overridePath(segments: StaticPath): string {
  return segments
    .map((segment, index) =>
      typeof segment === 'number' ? `[${segment}]` : `${index === 0 ? '' : '.'}${segment}`,
    )
    .join('');
}

function overrideSubject(path: StaticPath): string {
  const [component, ...rest] = path;
  return rest.length ? `${component} override ${overridePath(rest)}` : `${component} override`;
}

function unreadableMessage(issue: StaticIssue): string {
  if (issue.kind === 'spread') {
    return issue.path.length
      ? `${overrideSubject(issue.path)} spread must resolve to a static object.`
      : 'Spread entries must resolve to a static object.';
  }
  if (issue.kind === 'name') {
    const subject = issue.path.length ? overrideSubject(issue.path) : 'openKnowledge';
    return `${subject} member ${issue.node.getText()} must have a static name.`;
  }
  if (issue.path.length === 0) return ROOT_OVERRIDE_MESSAGE;
  if (issue.path.length === 1) return `${issue.path[0]} override must be a static object.`;
  return `${overrideSubject(issue.path)} must be a static value.`;
}

function samePath(left: StaticPath, right: StaticPath): boolean {
  return left.length === right.length && left.every((segment, index) => right[index] === segment);
}

function overrideSeverity(
  path: StaticPath,
  memberDepth: number,
  members: readonly StaticMember[],
): CustomComponentDiagnostic['severity'] {
  if (memberDepth < 2) return 'error';
  if (path.length < 2) return 'warning';
  const field = path.slice(0, 2);
  const member = members.findLast((candidate) => samePath(candidate.path, field));
  return member?.direct !== false && Object.hasOwn(DefaultComponentOverrideSchema.shape, field[1])
    ? 'error'
    : 'warning';
}

function dropOverride(overrides: JsonObject, path: StaticPath): void {
  const [component, field, prop] = path.map(String);
  const override = overrides[component];
  if (field === undefined || !isJsonObject(override)) {
    delete overrides[component];
    return;
  }
  const props = override.props;
  if (field === 'props' && prop !== undefined && isJsonObject(props)) delete props[prop];
  else delete override[field];
}

function dropMember(overrides: JsonObject, path: StaticPath): void {
  let parent: StaticEvaluation['value'] = overrides;
  for (const segment of path.slice(0, -1)) {
    parent = isJsonObject(parent) ? parent[String(segment)] : undefined;
  }
  if (isJsonObject(parent)) delete parent[String(path.at(-1))];
}

function readOverrides(
  sourceFile: SourceFile,
  diagnostics: CustomComponentDiagnostic[],
): ReadOverridesResult {
  const initializer = sourceFile.getVariableDeclaration(OVERRIDES_EXPORT)?.getInitializer();
  const { value, issues, members } = initializer ? evaluateStatic(initializer) : staticValue({});
  const locate = (path: StaticPath): MorphNode => {
    for (let length = path.length; length > 0; length -= 1) {
      const prefix = path.slice(0, length);
      const member = members.findLast((candidate) => samePath(candidate.path, prefix));
      if (member) return member.node;
    }
    return initializer ?? sourceFile;
  };
  const report: ReportOverride = (path, message, severity) =>
    diagnostics.push(
      diagnostic(
        locate(path),
        'override-invalid',
        message,
        severity ?? overrideSeverity(path, path.length, members),
      ),
    );
  for (const issue of issues) {
    const memberDepth = issue.path.length + (issue.kind === 'value' ? 0 : 1);
    diagnostics.push(
      diagnostic(
        issue.node,
        'override-invalid',
        unreadableMessage(issue),
        overrideSeverity(issue.path, memberDepth, members),
      ),
    );
  }
  if (!isJsonObject(value)) {
    if (value !== NOT_STATIC) report([], ROOT_OVERRIDE_MESSAGE);
    return { overrides: new Map(), report };
  }
  const ComponentOverridesSchema = z.record(z.string(), DefaultComponentOverrideSchema);
  let parsed = ComponentOverridesSchema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.map((segment) =>
        typeof segment === 'number' ? segment : String(segment),
      );
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          const member = [...path, key];
          report(member, `${overrideSubject(member)} is not a supported field.`, 'warning');
          dropMember(value, member);
        }
        continue;
      }
      report(path, `${overrideSubject(path)}: ${issue.message}`);
      dropOverride(value, path);
    }
    parsed = ComponentOverridesSchema.safeParse(value);
  }
  return { overrides: new Map(Object.entries(parsed.success ? parsed.data : {})), report };
}

interface InferredPropType {
  type: PropDef['type'];
  enumValues?: [string, ...string[]];
}

function inferPrimitiveDefaultType(
  defaultValue: CustomComponentJsonValue | undefined,
): InferredPropType | undefined {
  if (typeof defaultValue === 'string') return { type: 'string' };
  if (typeof defaultValue === 'number') return { type: 'number' };
  if (typeof defaultValue === 'boolean') return { type: 'boolean' };
  return undefined;
}

function declaredLiterals(node: MorphNode | undefined, seen: Set<MorphNode>): string[] {
  if (!node || seen.has(node)) return [];
  seen.add(node);
  if (Node.isPropertySignature(node) || Node.isTypeAliasDeclaration(node)) {
    return declaredLiterals(node.getTypeNode(), seen);
  }
  if (Node.isUnionTypeNode(node)) {
    return node.getTypeNodes().flatMap((member) => declaredLiterals(member, seen));
  }
  if (Node.isParenthesizedTypeNode(node)) return declaredLiterals(node.getTypeNode(), seen);
  if (Node.isLiteralTypeNode(node)) {
    const literal = node.getLiteral();
    return Node.isStringLiteral(literal) || Node.isNoSubstitutionTemplateLiteral(literal)
      ? [literal.getLiteralValue()]
      : [];
  }
  if (Node.isTypeReference(node)) {
    const symbol = node.getTypeName().getSymbol();
    const alias = (symbol?.getAliasedSymbol() ?? symbol)
      ?.getDeclarations()
      .find((declaration) => Node.isTypeAliasDeclaration(declaration));
    return declaredLiterals(alias, seen);
  }
  return [];
}

function inDeclaredOrder(values: string[], location: MorphNode): string[] {
  const order = declaredLiterals(location, new Set());
  const rank = (value: string) => {
    const index = order.indexOf(value);
    return index === -1 ? order.length : index;
  };
  return values.toSorted((left, right) => rank(left) - rank(right));
}

function inferPropType(type: Type, location: MorphNode): InferredPropType | undefined {
  const candidates = (type.isUnion() ? type.getUnionTypes() : [type]).filter(
    (candidate) => !candidate.isNull() && !candidate.isUndefined(),
  );
  if (candidates.length === 0) return undefined;
  if (candidates.every((candidate) => candidate.isBoolean() || candidate.isBooleanLiteral())) {
    return { type: 'boolean' };
  }
  if (candidates.every((candidate) => candidate.isStringLiteral())) {
    const enumValues = inDeclaredOrder(
      candidates.map((candidate) => candidate.getLiteralValue() as string),
      location,
    );
    return { type: 'enum', enumValues: enumValues as [string, ...string[]] };
  }
  if (candidates.length !== 1) return undefined;
  const candidate = candidates[0];
  if (candidate.isString()) return { type: 'string' };
  if (candidate.isNumber() || candidate.isNumberLiteral()) return { type: 'number' };
  const alias = candidate.getAliasSymbol()?.getName();
  const text = candidate.getText(location);
  if (alias === 'ReactNode' || /(^|\.)ReactNode$/.test(text)) return { type: 'reactnode' };
  return undefined;
}

function isReactIntrinsicProperty(property: MorphSymbol): boolean {
  const declarations = property.getDeclarations();
  return (
    declarations.length > 0 &&
    declarations.every((declaration) =>
      declaration.getSourceFile().getFilePath().replaceAll('\\', '/').includes('/@types/react/'),
    )
  );
}

function checkedOverrideDefault(
  component: string,
  prop: string,
  inferred: InferredPropType,
  defaultValue: CustomComponentJsonValue | undefined,
  report: ReportOverride,
): CustomComponentJsonValue | undefined {
  if (defaultValue === undefined) return undefined;
  const checked = SerializablePropDefSchema.safeParse({
    name: prop,
    required: false,
    ...inferred,
    defaultValue,
  });
  const issue = checked.error?.issues.find((candidate) => candidate.path[0] === 'defaultValue');
  if (!issue) return defaultValue;
  const path = [component, 'props', prop, 'defaultValue'];
  report(path, `${overrideSubject(path)}: ${issue.message}`);
  return undefined;
}

function lastJsDoc(node: MorphNode | undefined): JSDoc | undefined {
  return node?.getChildrenOfKind(SyntaxKind.JSDoc).at(-1);
}

function summary(doc: JSDoc): string | undefined {
  const paragraphs = (doc.getCommentText() ?? '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return paragraphs.length ? paragraphs.join('\n\n') : undefined;
}

function propDescription(property: MorphSymbol): string | undefined {
  for (const declaration of property.getDeclarations()) {
    const doc = lastJsDoc(declaration);
    const description = doc ? summary(doc) : undefined;
    if (description) return description;
  }
  return undefined;
}

type InferredRenderer = Pick<CustomComponentManifestEntry, 'props' | 'hasChildren'>;

function inferRenderer(
  component: string,
  renderer: Expression,
  diagnostics: CustomComponentDiagnostic[],
  report: ReportOverride,
  propDeclarations: Set<ts.Node>,
  propOverrides: Readonly<NonNullable<DefaultComponentOverride['props']>> = {},
): InferredRenderer | undefined {
  const type = renderer.getType();
  const signature = [...type.getCallSignatures(), ...type.getConstructSignatures()][0];
  if (!signature) {
    diagnostics.push(
      diagnostic(
        renderer,
        'renderer-unresolved',
        'The analyzer cannot read the props of this renderer from its type.',
        'warning',
      ),
    );
    return undefined;
  }
  const parameter = signature.getParameters()[0];
  if (!parameter) return { props: [], hasChildren: false };
  const propsType = parameter.getTypeAtLocation(renderer);
  const props: PropDef[] = [];
  const declared = new Set<string>();
  let hasChildren = false;
  for (const property of propsType.getProperties()) {
    const name = property.getName();
    declared.add(name);
    for (const declaration of property.getDeclarations()) {
      propDeclarations.add(declaration.compilerNode);
    }
    const description = propDescription(property);
    if (name === 'children') {
      hasChildren = true;
      if (!property.isOptional()) {
        props.push({
          name,
          type: 'reactnode',
          required: true,
          ...(description === undefined ? {} : { description }),
        });
      }
      continue;
    }
    if (isReactIntrinsicProperty(property)) continue;
    const declaration = property.getDeclarations()[0];
    const location = declaration ?? renderer;
    const override = propOverrides[name];
    const inferred =
      inferPropType(property.getTypeAtLocation(location), location) ??
      inferPrimitiveDefaultType(override?.defaultValue);
    if (!inferred) {
      if (override?.hidden !== true) {
        diagnostics.push(
          diagnostic(
            location,
            'prop-unsupported',
            `The analyzer cannot read the type of prop ${name}, so it leaves the prop out.`,
            'warning',
          ),
        );
      }
      continue;
    }
    const defaultValue = checkedOverrideDefault(
      component,
      name,
      inferred,
      override?.defaultValue,
      report,
    );
    const {
      defaultValue: _overrideDefault,
      hidden,
      omitOnDefault,
      hideWhen: _hideWhen,
      ...editorHints
    } = override ?? {};
    props.push({
      name,
      type: inferred.type,
      required: !property.isOptional(),
      ...(inferred.enumValues ? { enumValues: inferred.enumValues } : {}),
      ...(defaultValue === undefined ? {} : { defaultValue }),
      ...(description === undefined ? {} : { description }),
      ...(hidden === undefined ? {} : { hidden }),
      ...(omitOnDefault === undefined ? {} : { omitOnDefault }),
      ...checkedEditorHints(component, name, inferred.type, editorHints, report),
    } as PropDef);
  }
  for (const name of Object.keys(propOverrides)) {
    if (declared.has(name)) continue;
    const path = [component, 'props', name];
    report(path, `${overrideSubject(path)} names no prop of ${component}.`);
  }
  return { props, hasChildren };
}

function propFields(type: PropDef['type']): ReadonlySet<string> {
  const variant = SerializablePropDefSchema.options.find(
    (option) => option.shape.type.value === type,
  );
  return new Set(variant === undefined ? [] : Object.keys(variant.shape));
}

function checkedEditorHints(
  component: string,
  prop: string,
  type: PropDef['type'],
  hints: Readonly<Record<string, unknown>>,
  report: ReportOverride,
): Record<string, unknown> {
  const fields = propFields(type);
  const applied: Record<string, unknown> = {};
  for (const [hint, value] of Object.entries(hints)) {
    if (fields.has(hint)) {
      applied[hint] = value;
      continue;
    }
    const path = [component, 'props', prop, hint];
    report(path, `${overrideSubject(path)} does not apply to a ${type} prop.`);
  }
  return applied;
}

type ReadPropDeclarations = ReadonlySet<ts.Node> | 'unknown';

function isDataDoc(
  owner: MorphNode,
  componentMap: Expression | undefined,
  propDeclarations: ReadPropDeclarations,
): boolean {
  if (Node.isPropertySignature(owner)) {
    return propDeclarations === 'unknown' || propDeclarations.has(owner.compilerNode);
  }
  if (Node.isPropertyAssignment(owner) || Node.isShorthandPropertyAssignment(owner)) {
    return componentMap !== undefined && owner.getParent() === componentMap;
  }
  return (
    Node.isVariableStatement(owner) &&
    owner.getDeclarations().some((declaration) => declaration.getName() === OVERRIDES_EXPORT)
  );
}

function strayComments(
  sourceFile: SourceFile,
  componentMap: Expression | undefined,
  propDeclarations: ReadPropDeclarations,
): CustomComponentDiagnostic[] {
  const data = new Set(
    sourceFile
      .getDescendantsOfKind(SyntaxKind.JSDoc)
      .filter((doc) => isDataDoc(doc.getParentOrThrow(), componentMap, propDeclarations))
      .map((doc) => doc.getStart()),
  );
  const comments = new Set<number>();
  for (const node of [sourceFile, ...sourceFile.getDescendants()]) {
    for (const range of [...node.getLeadingCommentRanges(), ...node.getTrailingCommentRanges()]) {
      comments.add(range.getPos());
    }
  }
  return [...comments]
    .filter((position) => !data.has(position))
    .sort((first, second) => first - second)
    .map((position) => ({
      code: 'comment-invalid',
      message: STRAY_COMMENT_MESSAGE,
      filePath: sourceFile.getFilePath(),
      line: sourceFile.getLineAndColumnAtPos(position).line,
      severity: 'error',
    }));
}

type ComponentMapMember = PropertyAssignment | ShorthandPropertyAssignment;

type ComponentDocs = Pick<CustomComponentManifestEntry, 'description' | 'example'>;

const EXAMPLE_FENCE = /^(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)\n?\1[ \t]*$/;
const EXAMPLE_FENCE_LANGUAGES = new Set(['', 'md', 'mdx', 'jsx', 'tsx']);

let exampleParser: MarkdownManager | undefined;
const exampleRegistry = createRegistry();

function exampleBlocks(example: string): JSONContent[] {
  exampleParser ??= new MarkdownManager({ extensions: sharedExtensions });
  const blocks = exampleParser.parseWithFallback(example).content ?? [];
  const [first] = blocks;
  const empty = blocks.length === 1 && first.type === 'paragraph' && !first.content?.length;
  return empty ? [] : blocks;
}

function blockComponent(block: JSONContent): string | undefined {
  const name: unknown = block.attrs?.componentName;
  if (block.type !== 'jsxComponent' || typeof name !== 'string' || !name) return undefined;
  const meta = exampleRegistry.get(name);
  return meta?.surface === 'compat' ? meta.rendersAs : name;
}

function parsedAs(blocks: readonly JSONContent[]): string {
  if (blocks.length === 0) return 'it parses to nothing';
  if (blocks.length > 1) return `it parses to ${blocks.length} blocks`;
  const [block] = blocks;
  const component = blockComponent(block);
  if (component) return `it parses to <${component}>`;
  if (block.type === 'rawMdxFallback') return 'its MDX does not parse';
  return `it parses to a ${block.type}`;
}

function rendererSymbol(member: ComponentMapMember): MorphSymbol | undefined {
  if (Node.isShorthandPropertyAssignment(member)) return member.getValueSymbol();
  const initializer = member.getInitializer();
  const renderer = initializer ? unwrapExpression(initializer) : undefined;
  return Node.isIdentifier(renderer) ? renderer.getSymbol() : undefined;
}

function declarationJsDoc(member: ComponentMapMember): JSDoc | undefined {
  for (const declaration of rendererSymbol(member)?.getDeclarations() ?? []) {
    if (declaration.getSourceFile() !== member.getSourceFile()) continue;
    const doc = lastJsDoc(
      Node.isVariableDeclaration(declaration) ? declaration.getVariableStatement() : declaration,
    );
    if (doc) return doc;
  }
  return undefined;
}

function readExample(component: string, text: string): { example: string } | { problem: string } {
  const fence = EXAMPLE_FENCE.exec(text);
  if (fence && !EXAMPLE_FENCE_LANGUAGES.has(fence[2].toLowerCase())) {
    return {
      problem: `${component} @example fence must be md, mdx, jsx or tsx, not ${fence[2]}.`,
    };
  }
  const example = (fence ? fence[3] : text).trim();
  const blocks = exampleBlocks(example);
  if (blocks.length === 1 && blockComponent(blocks[0]) === component) return { example };
  return {
    problem: `${component} @example must be one <${component}> block, but ${parsedAs(blocks)}.`,
  };
}

function componentDocs(
  component: string,
  member: ComponentMapMember,
  diagnostics: CustomComponentDiagnostic[],
): ComponentDocs {
  const doc = lastJsDoc(member) ?? declarationJsDoc(member);
  if (!doc) return {};
  const description = summary(doc);
  const docs: ComponentDocs = description ? { description } : {};
  const tag = doc.getTags().find((candidate) => candidate.getTagName() === 'example');
  if (!tag) return docs;
  const read = readExample(component, tag.getCommentText()?.trim() ?? '');
  if ('example' in read) return { ...docs, example: read.example };
  diagnostics.push(diagnostic(tag, 'example-invalid', read.problem, 'warning'));
  return docs;
}

function propHideRules(
  component: string,
  propOverrides: Readonly<NonNullable<DefaultComponentOverride['props']>>,
  props: readonly PropDef[],
  report: ReportOverride,
): Record<string, PropHideRule> | undefined {
  const names = new Set(props.map((prop) => prop.name));
  const rules: Record<string, PropHideRule> = {};
  for (const [name, { hideWhen }] of Object.entries(propOverrides)) {
    if (!hideWhen) continue;
    if (names.has(name) && names.has(hideWhen.prop)) {
      rules[name] = hideWhen;
      continue;
    }
    const path = [component, 'props', name, 'hideWhen'];
    report(path, `${overrideSubject(path)} must name props of ${component}.`);
  }
  return Object.keys(rules).length > 0 ? rules : undefined;
}

function analyzeEntry(sourceFile: SourceFile): AnalyzedDefaultComponents {
  const hideRules: HideRules = {};
  const mapExpression = sourceFile.getVariableDeclaration(COMPONENT_MAP_EXPORT)?.getInitializer();
  const diagnostics: CustomComponentDiagnostic[] = [];
  const members = mapMembers(mapExpression, diagnostics);
  const everySpreadResolved = diagnostics.length === 0;
  if (!members) {
    diagnostics.push(
      diagnostic(
        sourceFile,
        'default-export-invalid',
        `${COMPONENT_MAP_EXPORT} must resolve to a static component object.`,
      ),
    );
    return {
      manifest: { version: CUSTOM_COMPONENT_MANIFEST_VERSION, components: [] },
      diagnostics,
      hideRules,
    };
  }

  const componentMap = mapExpression === undefined ? undefined : unwrapExpression(mapExpression);
  const { overrides, report } = readOverrides(sourceFile, diagnostics);
  const components: CustomComponentManifestEntry[] = [];
  const propDeclarations = new Set<ts.Node>();
  let propsKnown = everySpreadResolved;
  for (const member of members) {
    if (
      (!Node.isPropertyAssignment(member) && !Node.isShorthandPropertyAssignment(member)) ||
      Node.isComputedPropertyName(member.getNameNode())
    ) {
      diagnostics.push(
        diagnostic(
          member,
          'component-map-invalid',
          'Component maps must use static property or shorthand entries.',
        ),
      );
      propsKnown = false;
      continue;
    }
    const name = unquote(member.getName());
    if (!COMPONENT_NAME.test(name)) {
      diagnostics.push(diagnostic(member, 'component-name-invalid', COMPONENT_NAME_MESSAGE));
      propsKnown = false;
      continue;
    }
    const renderer = Node.isPropertyAssignment(member)
      ? member.getInitializer()
      : member.getNameNode();
    if (!Node.isExpression(renderer)) continue;
    const { props, ...override } = overrides.get(name) ?? {};
    const inferred = inferRenderer(
      name,
      unwrapExpression(renderer),
      diagnostics,
      report,
      propDeclarations,
      props,
    );
    if (inferred === undefined) {
      propsKnown = false;
    } else {
      const rules = propHideRules(name, props ?? {}, inferred.props, report);
      if (rules) hideRules[name] = rules;
    }
    components.push({
      name,
      displayName: humanize(name),
      ...override,
      ...componentDocs(name, member, diagnostics),
      ...(inferred ?? { props: [], hasChildren: false }),
    });
  }
  return {
    manifest: { version: CUSTOM_COMPONENT_MANIFEST_VERSION, components },
    diagnostics: [
      ...strayComments(sourceFile, componentMap, propsKnown ? propDeclarations : 'unknown'),
      ...diagnostics,
    ],
    hideRules,
  };
}

export interface AnalyzeDefaultComponentsOptions {
  tsconfig: string;
  sourceText?: string;
}

function withoutRendererModules(sourcePath: string): ResolutionHostFactory {
  const entry = resolve(sourcePath);
  return (host, getCompilerOptions) => ({
    resolveModuleNames: (moduleNames, containingFile) =>
      moduleNames.map((name) =>
        name.startsWith('.') && resolve(containingFile) === entry
          ? undefined
          : ts.resolveModuleName(name, containingFile, getCompilerOptions(), host).resolvedModule,
      ),
  });
}

export function analyzeDefaultComponents(
  sourcePath: string,
  options: AnalyzeDefaultComponentsOptions,
): AnalyzedDefaultComponents {
  const project = new Project({
    tsConfigFilePath: options.tsconfig,
    skipAddingFilesFromTsConfig: true,
    resolutionHost: withoutRendererModules(sourcePath),
  });
  const sourceFile =
    options.sourceText === undefined
      ? project.addSourceFileAtPath(sourcePath)
      : project.createSourceFile(sourcePath, options.sourceText, { overwrite: true });
  project.resolveSourceFileDependencies();
  return analyzeEntry(sourceFile);
}
