import type { RuleTester } from 'oxlint/plugins-dev';
// @ts-expect-error untyped ESM lint-plugin module
import { docsUrl } from '../docs.mjs';

type Rule = Parameters<RuleTester['run']>[1];

const URL: string = docsUrl('require-reduced-motion-guard');

const SMOOTH_SCROLL_MESSAGE = `Unconditional smooth scroll (\`behavior: 'smooth'\`). Use \`smoothScrollBehavior()\` from \`@/hooks/use-reduced-motion\` so \`prefers-reduced-motion: reduce\` scrolls immediately. See ${URL}`;

const SCROLL_SMOOTH_CLASS_MESSAGE = `Unguarded \`scroll-smooth\` utility. Prefix with \`motion-safe:scroll-smooth\` or pair with \`motion-reduce:scroll-auto\` so \`prefers-reduced-motion: reduce\` scrolls immediately. See ${URL}`;

function motionUtilityMessage(token: string): string {
  return `Unguarded Tailwind motion utility (\`${token}\`). Prefix with \`motion-safe:${token}\` or pair with \`motion-reduce:animate-none\` so \`prefers-reduced-motion: reduce\` stops the animation. See ${URL}`;
}

const UTILITY_TOKEN_RE = /^((?:[^:\s]+:)*)(animate-(?:pulse|bounce|ping)|scroll-smooth)$/;
const MOTION_SAFE_VARIANT_RE = /(?:^|:)motion-safe:/;
const MOTION_REDUCE_ANIMATE_NONE_RE = /(?:^|[\s"'`])motion-reduce:animate-none(?=$|[\s"'`])/;
const MOTION_REDUCE_SCROLL_AUTO_RE = /(?:^|[\s"'`])motion-reduce:scroll-auto(?=$|[\s"'`])/;
const CLASS_HELPER_NAMES = new Set(['cn', 'clsx', 'cva', 'twMerge']);

interface AstNode {
  type: string;
  parent?: AstNode | null;
  callee?: AstNode;
  name?: string;
  computed?: boolean;
  key?: AstNode;
  value?: unknown;
  expressions?: readonly unknown[];
  quasis?: readonly { value: { cooked?: string | null; raw: string } }[];
}

function isClassHelperCall(node: AstNode): boolean {
  return (
    node.type === 'CallExpression' &&
    node.callee?.type === 'Identifier' &&
    typeof node.callee.name === 'string' &&
    CLASS_HELPER_NAMES.has(node.callee.name)
  );
}

function enclosingClassScope(node: AstNode): AstNode {
  let scope = node;
  let current = node.parent;
  while (current != null) {
    if (
      current.type === 'TemplateLiteral' ||
      current.type === 'ArrayExpression' ||
      current.type === 'JSXAttribute' ||
      isClassHelperCall(current)
    ) {
      scope = current;
      if (current.type === 'JSXAttribute') break;
      current = current.parent;
      continue;
    }
    if (
      current.type === 'ConditionalExpression' ||
      current.type === 'LogicalExpression' ||
      current.type === 'JSXExpressionContainer'
    ) {
      current = current.parent;
      continue;
    }
    break;
  }
  return scope;
}

function isBehaviorKey(key: AstNode | undefined, computed: boolean | undefined): boolean {
  if (computed || key == null) return false;
  if (key.type === 'Identifier') return key.name === 'behavior';
  if (key.type === 'Literal') return key.value === 'behavior';
  return false;
}

function isSmoothLiteral(node: AstNode | undefined): boolean {
  if (node == null) return false;
  if (node.type === 'Literal') return node.value === 'smooth';
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0) {
    return node.quasis?.[0]?.value.cooked === 'smooth';
  }
  return false;
}

export const requireReducedMotionGuard: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Smooth scrolling and continuous Tailwind animation utilities must honor prefers-reduced-motion.',
      url: URL,
    },
  },
  create(context) {
    const source = context.sourceCode;

    function checkClassString(node: AstNode, text: string): void {
      let scopeText: string | undefined;
      const reportedTokens = new Set<string>();
      for (const token of text.split(/\s+/)) {
        const match = UTILITY_TOKEN_RE.exec(token);
        if (match === null) continue;
        const prefix = match[1];
        const base = match[2];
        if (MOTION_SAFE_VARIANT_RE.test(prefix)) continue;
        if (reportedTokens.has(base)) continue;
        scopeText ??= source.getText(enclosingClassScope(node) as never);
        if (base === 'scroll-smooth') {
          if (MOTION_REDUCE_SCROLL_AUTO_RE.test(scopeText)) continue;
          reportedTokens.add(base);
          context.report({ node: node as never, message: SCROLL_SMOOTH_CLASS_MESSAGE });
        } else {
          if (MOTION_REDUCE_ANIMATE_NONE_RE.test(scopeText)) continue;
          reportedTokens.add(base);
          context.report({ node: node as never, message: motionUtilityMessage(base) });
        }
      }
    }

    return {
      Property(node) {
        const prop = node as unknown as AstNode;
        if (isBehaviorKey(prop.key, prop.computed) && isSmoothLiteral(prop.value as AstNode)) {
          context.report({ node, message: SMOOTH_SCROLL_MESSAGE });
        }
      },
      Literal(node) {
        if (typeof node.value === 'string') {
          checkClassString(node as unknown as AstNode, node.value);
        }
      },
      TemplateElement(node) {
        checkClassString(node as unknown as AstNode, node.value.raw);
      },
    };
  },
};
