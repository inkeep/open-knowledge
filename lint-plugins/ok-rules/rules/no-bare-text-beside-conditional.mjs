import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-bare-text-beside-conditional');

const AFTER_MESSAGE = `Bare text right after a conditional element. Browser page translation replaces this text node, so React's \`insertBefore\` against it throws when the condition flips and the app falls to its error screen. Wrap the text in its own \`<span>\`. See ${URL}`;

const BRANCH_MESSAGE = `Conditional that renders bare text in one branch and an element or nothing in another. Browser page translation replaces this text node, so React's \`removeChild\` of it throws when the condition flips and the app falls to its error screen. Wrap the text branch in its own \`<span>\`. See ${URL}`;

const SWAP_MESSAGE = `Conditional that swaps a string for a Lingui component. React replaces one text node with another, and its \`removeChild\` of the old one throws once browser page translation has replaced it, so the app falls to its error screen. Render every branch the same way, all \`<Trans>\` or all \`t\`. See ${URL}`;

const LINGUI_MODULES = new Set(['@lingui/react', '@lingui/react/macro']);

const LINGUI_TEXT_COMPONENTS = new Set(['Trans', 'Plural', 'Select', 'SelectOrdinal']);

const NOTHING = { type: 'Nothing' };

const FRAGMENT_NAMES = new Set(['Fragment', 'React.Fragment']);

function isBlankText(node) {
  return node.type === 'JSXText' && !node.value.trim();
}

function isConditional(node) {
  return node.type === 'ConditionalExpression' || node.type === 'LogicalExpression';
}

function branches(node) {
  if (node.type === 'ConditionalExpression') {
    return [...branches(node.consequent), ...branches(node.alternate)];
  }
  if (node.type === 'LogicalExpression') {
    const left = node.operator === '&&' ? [NOTHING] : branches(node.left);
    return [...left, ...branches(node.right)];
  }
  return [node];
}

function rendersNothing(node) {
  if (node === NOTHING) return true;
  if (node.type === 'Identifier') return node.name === 'undefined';
  return (
    node.type === 'Literal' && (node.value === null || node.value === false || node.value === '')
  );
}

export const noBareTextBesideConditional = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Text beside a conditional element sits in its own element, so browser page translation cannot make React lose the text node it inserts against or removes.',
      url: URL,
    },
  },
  create(context) {
    const source = context.sourceCode;
    const textComponents = new Set();

    function isTextComponent(node) {
      const name = node.openingElement.name;
      return name.type === 'JSXIdentifier' && textComponents.has(name.name);
    }

    function isTextValue(node) {
      if (node.type === 'Literal')
        return typeof node.value === 'string' && node.value.trim() !== '';
      if (node.type === 'TemplateLiteral') return true;
      if (node.type === 'TaggedTemplateExpression') {
        return node.tag.type === 'Identifier' && node.tag.name === 't';
      }
      if (node.type === 'CallExpression') {
        return node.callee.type === 'Identifier' && node.callee.name === 't';
      }
      if (node.type === 'JSXElement') return isTextComponent(node);
      if (isConditional(node)) {
        const all = branches(node);
        return (
          all.some(isTextValue) &&
          all.every((branch) => rendersNothing(branch) || isTextValue(branch))
        );
      }
      return false;
    }

    function rendersElement(node) {
      return node.type === 'JSXFragment' || (node.type === 'JSXElement' && !isTextComponent(node));
    }

    function isBareText(child) {
      if (child.type === 'JSXText') return true;
      if (child.type === 'JSXElement') return isTextComponent(child);
      return child.type === 'JSXExpressionContainer' && isTextValue(child.expression);
    }

    function keyOf(element) {
      const key = element.openingElement.attributes.find(
        (attribute) => attribute.type === 'JSXAttribute' && attribute.name.name === 'key',
      );
      return key?.value ? source.getText(key.value) : '';
    }

    function identity(branch, index) {
      if (rendersNothing(branch)) return 'nothing';
      if (branch.type === 'JSXFragment') return `fragment:${index}`;
      if (branch.type === 'JSXElement' && !isTextComponent(branch)) {
        const name = source.getText(branch.openingElement.name);
        if (FRAGMENT_NAMES.has(name)) return `fragment:${index}`;
        return `element:${source.getText(branch.openingElement.name)}:${keyOf(branch)}`;
      }
      if (isTextValue(branch))
        return branch.type === 'JSXElement' ? 'text:component' : 'text:string';
      return `unknown:${index}`;
    }

    function isConditionalElement(child) {
      if (child.type !== 'JSXExpressionContainer' || !isConditional(child.expression)) return false;
      const all = branches(child.expression);
      return all.some(rendersElement) && new Set(all.map(identity)).size > 1;
    }

    function fragmentText(fragment) {
      return fragment.children.flatMap((child) => {
        if (child.type === 'JSXFragment') return fragmentText(child);
        return !isBlankText(child) && isBareText(child) ? [child] : [];
      });
    }

    function removableText(child, onlyChild) {
      if (child.type !== 'JSXExpressionContainer' || !isConditional(child.expression)) return [];
      const all = branches(child.expression);
      const inFragments = all
        .filter((branch) => branch.type === 'JSXFragment')
        .flatMap(fragmentText);
      if (!all.some((branch) => rendersElement(branch) || rendersNothing(branch)))
        return inFragments;
      const bare = all.filter(
        (branch) => isTextValue(branch) && (!onlyChild || branch.type === 'JSXElement'),
      );
      return [...bare, ...inFragments];
    }

    function textKinds(nodes) {
      const kinds = new Set(
        nodes
          .flatMap((node) => (isConditional(node) ? branches(node) : [node]))
          .filter(isTextValue)
          .map((node) => node.type === 'JSXElement'),
      );
      return kinds.size > 1;
    }

    function soleChild(element) {
      const filled = element.children.filter((child) => !isBlankText(child));
      if (filled.length !== 1) return undefined;
      return filled[0].type === 'JSXExpressionContainer' ? filled[0].expression : filled[0];
    }

    function swapsStringForComponent(child) {
      if (child.type !== 'JSXExpressionContainer' || !isConditional(child.expression)) return false;
      const all = branches(child.expression);
      if (textKinds(all)) return true;
      const wrappers = Map.groupBy(
        all.filter((branch) => branch.type === 'JSXElement' && !isTextComponent(branch)),
        identity,
      );
      return [...wrappers.values()].some((group) =>
        textKinds(group.map(soleChild).filter((node) => node !== undefined)),
      );
    }

    function checkChildren(children) {
      const filled = children.filter((child) => !isBlankText(child));
      let previous;
      for (const child of filled) {
        const removable = removableText(child, filled.length === 1);
        for (const branch of removable) context.report({ node: branch, message: BRANCH_MESSAGE });
        if (swapsStringForComponent(child)) {
          context.report({ node: child.expression, message: SWAP_MESSAGE });
        }
        if (
          removable.length === 0 &&
          previous &&
          isConditionalElement(previous) &&
          isBareText(child)
        ) {
          context.report({ node: child, message: AFTER_MESSAGE });
        }
        previous = child;
      }
    }

    return {
      ImportDeclaration(node) {
        if (!LINGUI_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === 'ImportSpecifier' &&
            LINGUI_TEXT_COMPONENTS.has(specifier.imported.name)
          ) {
            textComponents.add(specifier.local.name);
          }
        }
      },
      JSXElement(node) {
        checkChildren(node.children);
      },
      JSXFragment(node) {
        checkChildren(node.children);
      },
    };
  },
};
