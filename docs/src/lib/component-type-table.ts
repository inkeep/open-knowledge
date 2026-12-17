import { builtInComponents, propDescription } from '@inkeep/openknowledge-core/registry';
import type { PropDef, PropDefEnum } from '@inkeep/openknowledge-core/registry/types';

export interface ComponentPropRow {
  name: string;
  type: string;
  required: boolean;
  default?: string;
  description?: string;
}

function typeLabel(prop: PropDef): string {
  switch (prop.type) {
    case 'enum':
      return prop.enumValues.map((value) => `'${value}'`).join(' | ');
    case 'reactnode':
      return 'ReactNode';
    default:
      return prop.type;
  }
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function unsetChoiceNote(prop: PropDefEnum): string {
  const unset =
    prop.unsetChoiceLabel === 'default'
      ? 'Leave it out for the default, shown as Default in the Properties panel.'
      : 'Leave it out for none, shown as None in the Properties panel.';
  return prop.defaultValue === undefined
    ? unset
    : `${unset} A block inserted from the slash menu starts at \`${String(prop.defaultValue)}\`.`;
}

function hasUnsetChoice(prop: PropDef): prop is PropDefEnum & { unsetChoice: true } {
  return prop.type === 'enum' && prop.unsetChoice === true;
}

function rowDescription(prop: PropDef): string | undefined {
  const described = propDescription(prop);
  if (!hasUnsetChoice(prop)) return described;
  return described ? `${sentence(described)} ${unsetChoiceNote(prop)}` : unsetChoiceNote(prop);
}

function propRow(prop: PropDef): ComponentPropRow {
  const description = rowDescription(prop);
  return {
    name: prop.name,
    type: typeLabel(prop),
    required: prop.required,
    ...(!hasUnsetChoice(prop) && 'defaultValue' in prop && prop.defaultValue !== undefined
      ? { default: String(prop.defaultValue) }
      : {}),
    ...(description ? { description } : {}),
  };
}

export function componentPropRows(name: string): ComponentPropRow[] {
  const component = builtInComponents.find(
    (meta) => meta.surface === 'canonical' && meta.name === name,
  );
  if (component === undefined) throw new Error(`No built-in component is named ${name}.`);
  return component.props.filter((prop) => prop.hidden !== true).map(propRow);
}
