import type { RuleTester } from 'oxlint/plugins-dev';
// @ts-expect-error untyped ESM lint-plugin module
import { docsUrl } from '../docs.mjs';
// @ts-expect-error untyped ESM lint-plugin module
import { elementName, isClassNameAttribute } from '../jsx.mjs';
// @ts-expect-error untyped ESM lint-plugin module
import { findAttribute as findUntypedAttribute } from '../jsx-props.mjs';

type Rule = Parameters<RuleTester['run']>[1];
type Visitor = ReturnType<NonNullable<Rule['create']>>;
type JsxElement = Parameters<NonNullable<Visitor['JSXElement']>>[0];
type JsxOpeningElement = JsxElement['openingElement'];
type JsxAttribute = Extract<JsxOpeningElement['attributes'][number], { type: 'JSXAttribute' }>;

const URL: string = docsUrl('settings-nav-button');

const LINK_MESSAGE = `Link styled as a button with no right chevron. Use SettingsNavButton, which adds the chevron to a link that goes to another page. See ${URL}`;

const CLICK_MESSAGE = `Button that goes to another page from its click handler. Use SettingsNavButton with a TanStack Router Link. See ${URL}`;

const SKIPPED_KEYS = new Set(['parent', 'loc', 'range']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function calleeName(callee: unknown): unknown {
  if (!isRecord(callee)) return undefined;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && isRecord(callee.property)) return callee.property.name;
  return undefined;
}

function containsCall(value: unknown, name: string): boolean {
  if (Array.isArray(value)) return value.some((child) => containsCall(child, name));
  if (!isRecord(value)) return false;
  if (value.type === 'CallExpression' && calleeName(value.callee) === name) return true;
  return Object.keys(value).some((key) => !SKIPPED_KEYS.has(key) && containsCall(value[key], name));
}

const findAttribute: (opening: JsxOpeningElement, name: string) => JsxAttribute | null =
  findUntypedAttribute;

function expressionOf(attribute: JsxAttribute | null) {
  return attribute?.value?.type === 'JSXExpressionContainer' ? attribute.value.expression : null;
}

function isAppPath(text: unknown): boolean {
  return typeof text === 'string' && text.startsWith('/') && !text.startsWith('//');
}

function hrefStaysInApp(opening: JsxOpeningElement): boolean {
  const value = findAttribute(opening, 'href')?.value;
  const href = value?.type === 'JSXExpressionContainer' ? value.expression : value;
  if (href?.type === 'Literal') return isAppPath(href.value);
  if (href?.type === 'TemplateLiteral') return isAppPath(href.quasis[0]?.value.cooked);
  return false;
}

function isLink(node: unknown): boolean {
  return (
    isRecord(node) &&
    node.type === 'JSXElement' &&
    isRecord(node.openingElement) &&
    elementName(node.openingElement) === 'Link'
  );
}

function linkStyledAsButton(opening: JsxOpeningElement): boolean {
  const name: string = elementName(opening);
  if (name !== 'Link' && !(name === 'a' && hrefStaysInApp(opening))) return false;
  return opening.attributes.some(
    (attribute) =>
      attribute.type === 'JSXAttribute' &&
      isClassNameAttribute(attribute) &&
      containsCall(expressionOf(attribute), 'buttonVariants'),
  );
}

function buttonRendersLink(element: JsxElement): boolean {
  const opening = element.openingElement;
  if (elementName(opening) !== 'Button') return false;
  if (isLink(expressionOf(findAttribute(opening, 'render')))) return true;
  return findAttribute(opening, 'asChild') !== null && element.children.some(isLink);
}

function buttonNavigatesOnClick(opening: JsxOpeningElement): boolean {
  if (elementName(opening) !== 'Button') return false;
  const handler = expressionOf(findAttribute(opening, 'onClick'));
  const isHandler =
    handler?.type === 'ArrowFunctionExpression' || handler?.type === 'FunctionExpression';
  return isHandler && containsCall(handler.body, 'navigate');
}

export const settingsNavButton: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'A settings control that goes to another page is a TanStack Router link with a right chevron, rendered by SettingsNavButton.',
      url: URL,
    },
  },
  create(context) {
    return {
      JSXElement(element) {
        const node = element.openingElement;
        if (linkStyledAsButton(node) || buttonRendersLink(element)) {
          context.report({ node, message: LINK_MESSAGE });
        } else if (buttonNavigatesOnClick(node)) {
          context.report({ node, message: CLICK_MESSAGE });
        }
      },
    };
  },
};
