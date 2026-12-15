import type svgr from 'vite-plugin-svgr';

type SvgrPluginOptions = NonNullable<Parameters<typeof svgr>[0]>;
type SvgrOptions = NonNullable<SvgrPluginOptions['svgrOptions']>;
type Template = NonNullable<SvgrOptions['template']>;

interface AstNode {
  type: string;
  [key: string]: unknown;
}

const ID_PREFIX = 'idPrefix';
const ID_REFERENCE = /url\(#([^)]+)\)/g;

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

function templateElement(raw: string, tail: boolean): AstNode {
  return { type: 'TemplateElement', value: { raw, cooked: raw }, tail };
}

function prefixedValue(quasis: readonly string[]): AstNode {
  return {
    type: 'JSXExpressionContainer',
    expression: {
      type: 'TemplateLiteral',
      quasis: quasis.map((raw, index) => templateElement(raw, index === quasis.length - 1)),
      expressions: quasis.slice(1).map(() => ({ type: 'Identifier', name: ID_PREFIX })),
    },
  };
}

function prefixedQuasis(name: string, value: string): string[] | null {
  if (name === 'id') return ['', `-${value}`];
  if ((name === 'href' || name === 'xlinkHref') && value.startsWith('#')) {
    return ['#', `-${value.slice(1)}`];
  }
  const quasis: string[] = [];
  let current = '';
  let rest = 0;
  for (const match of value.matchAll(ID_REFERENCE)) {
    const start = match.index;
    quasis.push(`${current}${value.slice(rest, start)}url(#`);
    current = `-${match[1]})`;
    rest = start + match[0].length;
  }
  if (quasis.length === 0) return null;
  quasis.push(`${current}${value.slice(rest)}`);
  return quasis;
}

function prefixAttribute(attribute: unknown): boolean {
  if (!isAstNode(attribute) || attribute.type !== 'JSXAttribute') return false;
  const name = isAstNode(attribute.name) ? attribute.name.name : undefined;
  const value = attribute.value;
  if (typeof name !== 'string' || !isAstNode(value) || value.type !== 'StringLiteral') return false;
  if (typeof value.value !== 'string') return false;
  const quasis = prefixedQuasis(name, value.value);
  if (quasis === null) return false;
  attribute.value = prefixedValue(quasis);
  return true;
}

function prefixIds(node: unknown): boolean {
  if (!isAstNode(node) || node.type !== 'JSXElement') return false;
  let found = false;
  const opening = node.openingElement;
  if (isAstNode(opening) && Array.isArray(opening.attributes)) {
    for (const attribute of opening.attributes) found = prefixAttribute(attribute) || found;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) found = prefixIds(child) || found;
  }
  return found;
}

const template: Template = (variables, { tpl }) => {
  if (!prefixIds(variables.jsx)) {
    return tpl`
${variables.imports};
${variables.interfaces};
const ${variables.componentName} = (${variables.props}) => (
  ${variables.jsx}
);
${variables.exports};
`;
  }
  return tpl`
${variables.imports};
import { useId } from 'react';
${variables.interfaces};
const ${variables.componentName} = (${variables.props}) => {
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return ${variables.jsx};
};
${variables.exports};
`;
};

export const APP_SVGR_OPTIONS: SvgrPluginOptions = {
  svgrOptions: { jsxRuntime: 'automatic', titleProp: true, template, runtimeConfig: false },
};
