import {
  builtInComponents,
  firstParagraph,
  propDescription,
} from '@inkeep/openknowledge-core/registry';
import type { JsxComponentMeta, PropDef } from '@inkeep/openknowledge-core/registry/types';

export type ReferencedComponent = Pick<
  JsxComponentMeta,
  'name' | 'displayName' | 'description' | 'example' | 'props' | 'legacyNames'
>;

export const BUILT_IN_COMPONENTS: readonly ReferencedComponent[] = builtInComponents.filter(
  (meta) => meta.surface === 'canonical',
);

function typeText(prop: PropDef): string {
  switch (prop.type) {
    case 'enum':
      return prop.enumValues.map((value) => JSON.stringify(value)).join(' | ');
    case 'reactnode':
      return 'Markdown content';
    default:
      return prop.type;
  }
}

function propLine(prop: PropDef): string {
  const defaultValue =
    'defaultValue' in prop && prop.defaultValue !== undefined && prop.defaultValue !== ''
      ? ` (default ${JSON.stringify(prop.defaultValue)})`
      : '';
  const description = propDescription(prop);
  return `- ${prop.name}${prop.required ? '' : '?'}: ${typeText(prop)}${defaultValue}.${description === undefined ? '' : ` ${description}`}`;
}

export function componentPropLines(component: ReferencedComponent): string[] {
  return component.props.filter((prop) => prop.hidden !== true).map(propLine);
}

export function findComponent(
  components: readonly ReferencedComponent[],
  name: string,
): ReferencedComponent | undefined {
  const folded = name.toLowerCase();
  return (
    components.find((component) => component.name === name) ??
    components.find(
      (component) =>
        component.name.toLowerCase() === folded ||
        component.displayName?.toLowerCase() === folded ||
        component.legacyNames?.some((legacyName) => legacyName.toLowerCase() === folded),
    )
  );
}

export function componentList(components: readonly ReferencedComponent[]): string {
  const rows = components.map(
    ({ name, description }) => `${name}: ${firstParagraph(description ?? '').trim()}`,
  );
  return [
    'Components that a page can use. components <Name> prints the props and an example of one.',
    '',
    ...rows,
    '',
  ].join('\n');
}

export function componentReference(component: ReferencedComponent): string {
  const props = componentPropLines(component);
  return [
    component.name,
    '',
    component.description ?? '',
    ...(component.example === undefined ? [] : ['', 'Example:', component.example]),
    '',
    'Props:',
    ...(props.length > 0 ? props : ['None.']),
    '',
  ].join('\n');
}
