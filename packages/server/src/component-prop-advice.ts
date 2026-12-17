import type { ComponentPropWarning } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { componentPropLines, type ReferencedComponent } from './component-reference.ts';
import { structureMdManager } from './md-manager.ts';

type PropProblem = ComponentPropWarning['problems'][number];

interface WrittenAttribute {
  readonly name: string;
  readonly value: unknown;
  readonly line: number | undefined;
}

function writtenAttributes(node: JSONContent): WrittenAttribute[] {
  const attributes: unknown = node.attrs?.attributes;
  if (!Array.isArray(attributes)) return [];
  return attributes.flatMap((attribute: unknown) => {
    if (typeof attribute !== 'object' || attribute === null) return [];
    const { type, name, value, position } = attribute as Record<string, unknown>;
    if (type !== 'mdxJsxAttribute' || typeof name !== 'string') return [];
    const line = (position as { start?: { line?: unknown } } | undefined)?.start?.line;
    return [{ name, value, line: typeof line === 'number' ? line : undefined }];
  });
}

function propProblem(
  component: ReferencedComponent,
  { name, value, line }: WrittenAttribute,
): PropProblem | undefined {
  const at = line === undefined ? {} : { line };
  const prop = component.props.find(
    (candidate) => candidate.name === name || candidate.legacyNames?.includes(name),
  );
  if (prop === undefined) return { ...at, prop: name };
  if (prop.type !== 'enum' || typeof value !== 'string' || prop.enumValues.includes(value)) {
    return undefined;
  }
  return value === '' && prop.unsetChoice === true ? undefined : { ...at, prop: name, value };
}

function writtenComponents(node: JSONContent, found: JSONContent[] = []): JSONContent[] {
  if (node.type === 'jsxComponent' || node.type === 'jsxInline') found.push(node);
  for (const child of node.content ?? []) writtenComponents(child, found);
  return found;
}

function tagPattern(components: readonly ReferencedComponent[]): RegExp {
  const names = components.flatMap(({ name, legacyNames }) => [name, ...(legacyNames ?? [])]);
  return new RegExp(`<(?:${names.join('|')})[\\s/>]`);
}

export function componentPropWarnings(
  source: string,
  components: readonly ReferencedComponent[],
): ComponentPropWarning[] {
  if (!tagPattern(components).test(source)) return [];
  const byName = new Map(components.map((component) => [component.name, component]));
  const problems = new Map<ReferencedComponent, PropProblem[]>();
  for (const node of writtenComponents(structureMdManager.parseWithFallback(source))) {
    const component = byName.get(String(node.attrs?.componentName));
    if (component === undefined) continue;
    for (const attribute of writtenAttributes(node)) {
      const problem = propProblem(component, attribute);
      if (problem === undefined) continue;
      problems.set(component, [...(problems.get(component) ?? []), problem]);
    }
  }
  return [...problems].map(([component, found]) => ({
    kind: 'component_prop_invalid',
    component: component.name,
    problems: found,
    props: componentPropLines(component),
  }));
}
