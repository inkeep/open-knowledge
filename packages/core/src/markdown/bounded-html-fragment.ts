import type { Element, Nodes, Root } from 'hast';
import { fromParse5 } from 'hast-util-from-parse5';
import {
  type DefaultTreeAdapterMap,
  defaultTreeAdapter,
  Parser,
  type Token,
  Tokenizer,
  type TreeAdapter,
} from 'parse5';

export class HtmlConversionLimitError extends Error {
  constructor(limit: string) {
    super(limit);
    this.name = 'HtmlConversionLimitError';
  }
}

class BoundedTokenizer extends Tokenizer {
  private tag: typeof this.currentToken = null;
  private tagAttributes = 0;
  private totalAttributes = 0;

  protected override _createAttr(first: string): void {
    if (this.tag !== this.currentToken) {
      this.tag = this.currentToken;
      this.tagAttributes = 0;
    }
    if (++this.tagAttributes > 256)
      throw new HtmlConversionLimitError('256 HTML attributes per tag');
    if (++this.totalAttributes > 8192) throw new HtmlConversionLimitError('8,192 HTML attributes');
    super._createAttr(first);
  }
}

class BoundedParser extends Parser<DefaultTreeAdapterMap> {
  private tokens = 0;

  private countToken() {
    if (++this.tokens > 262_144)
      throw new HtmlConversionLimitError('262,144 HTML character tokens');
  }

  override onCharacter(token: Token.CharacterToken) {
    this.countToken();
    super.onCharacter(token);
  }

  override onWhitespaceCharacter(token: Token.CharacterToken) {
    this.countToken();
    super.onWhitespaceCharacter(token);
  }

  override onNullCharacter(token: Token.CharacterToken) {
    this.countToken();
    super.onNullCharacter(token);
  }

  constructor(...args: ConstructorParameters<typeof Parser<DefaultTreeAdapterMap>>) {
    super(...args);
    this.tokenizer = new BoundedTokenizer(this.options, this);
  }
}

function checkDepth(depth: number) {
  if (depth > 128) throw new HtmlConversionLimitError('128 levels of HTML nesting');
}

function checkAttachedDepth(parent: DefaultTreeAdapterMap['parentNode'], depth: number) {
  checkDepth(depth);
  for (const child of parent.childNodes) {
    if ('childNodes' in child)
      checkAttachedDepth('content' in child ? child.content : child, depth + 1);
  }
}

function boundedAdapter(): TreeAdapter<DefaultTreeAdapterMap> {
  let nodes = 0;
  let depth = -1;
  function countNode() {
    if (++nodes > 16_384) throw new HtmlConversionLimitError('16,384 HTML nodes');
  }
  return {
    ...defaultTreeAdapter,
    onItemPush() {
      depth++;
    },
    onItemPop() {
      depth--;
    },
    createElement(...args) {
      checkDepth(depth + 1);
      countNode();
      return defaultTreeAdapter.createElement(...args);
    },
    createCommentNode(data) {
      countNode();
      return defaultTreeAdapter.createCommentNode(data);
    },
    setTemplateContent(element, content) {
      countNode();
      defaultTreeAdapter.setTemplateContent(element, content);
    },
    insertText(parent, text) {
      if (parent.childNodes.at(-1)?.nodeName !== '#text') countNode();
      defaultTreeAdapter.insertText(parent, text);
    },
    insertTextBefore(parent, text, reference) {
      const previous = parent.childNodes[parent.childNodes.lastIndexOf(reference) - 1];
      if (previous?.nodeName !== '#text') countNode();
      defaultTreeAdapter.insertTextBefore(parent, text, reference);
    },
  };
}

function splitGrowth(value: string): number {
  let growth = 0;
  let start = 0;
  for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', start)) {
    growth += i === start ? 1 : 2;
    start = i + 1;
  }
  return start === value.length && growth > 0 ? growth - 1 : growth;
}

class TableGrid {
  private rows = 0;
  private height = 0;
  private width = 1;
  private occupied = 0;
  private readonly ending = new Map<number, number>();

  include(node: Element) {
    if (node.tagName === 'tr') {
      this.rows++;
      this.occupied -= this.ending.get(this.rows) ?? 0;
    } else if (node.tagName === 'td' || node.tagName === 'th') {
      const columns = Math.max(1, Number.parseInt(String(node.properties.colSpan), 10) || 1);
      const rows = Math.max(1, Number.parseInt(String(node.properties.rowSpan), 10) || 1);
      const end = this.rows + rows;
      this.ending.set(end, (this.ending.get(end) ?? 0) + columns);
      this.occupied += columns;
      this.width = Math.max(this.width, this.occupied);
      this.height = Math.max(this.height, end - 1);
    }
  }

  projectedNodes() {
    return 1 + (Math.max(this.rows, this.height) + 1) * this.width;
  }
}

const URL_RESOLUTIONS = new Map([
  ['a', 1],
  ['img', 1],
  ['iframe', 1],
  ['input', 2],
  ['video', 2],
  ['audio', 2],
]);

const TEXT_BREAKS_PER_ELEMENT = 4;
const PERCENT_ENCODED_PER_CODE_UNIT = 9;
const RESOLVED_URL_SLACK = 16;
const LINK_COPY_SEPARATORS = 9;
const TEXT_COPY_SEPARATORS = 5;
const LINK_COPY_NODES = 3;

function resolvedBaseLength(href: string) {
  return URL.canParse(href) ? new URL(href).href.length : href.length;
}

function lineBreaks(value: string) {
  let count = 0;
  for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', i + 1)) count++;
  return count;
}

class LargestFour {
  private readonly values: number[] = [];

  add(value: number) {
    this.values.push(value);
    this.values.sort((a, b) => b - a);
    if (this.values.length > 4) this.values.pop();
  }

  sum(count: number) {
    return this.values.slice(0, count).reduce((total, value) => total + value, 0);
  }
}

interface DatalistCopy {
  readonly characters: LargestFour;
  readonly breaks: LargestFour;
}

interface ListInput {
  readonly copies: number;
  readonly link: boolean;
}

function checkExpansion(root: Root) {
  let nodes = 0;
  let notion = false;
  let splits = 0;
  let textLength = 0;
  let textBreaks = 0;
  let elements = 0;
  let resolutions = 0;
  let baseLength: number | undefined;
  const listInputs: ListInput[] = [];
  const openDatalists: DatalistCopy[] = [];
  const datalists: DatalistCopy[] = [];

  function walk(node: Nodes, table?: TableGrid) {
    nodes++;
    if (node.type === 'comment') {
      if (/notionvc:/i.test(node.value)) notion = true;
      if (table) nodes += splitGrowth(`<!--${node.value}-->`);
    }
    if (node.type === 'text') {
      textLength += node.value.length;
      textBreaks += lineBreaks(node.value);
      if (table) nodes += splitGrowth(node.value);
      else splits += splitGrowth(node.value);
    }
    const ownTable =
      node.type === 'element' && node.tagName === 'table' ? new TableGrid() : undefined;
    const grid = ownTable ?? table;
    const ownDatalist: DatalistCopy | undefined =
      node.type === 'element' && node.tagName === 'datalist'
        ? { characters: new LargestFour(), breaks: new LargestFour() }
        : undefined;
    const startText = textLength;
    const startBreaks = textBreaks;
    const startElements = elements;
    if (node.type === 'element') {
      elements++;
      grid?.include(node);
      const { properties, tagName } = node;
      if (tagName === 'base' && properties.href) {
        baseLength = Math.max(baseLength ?? 0, resolvedBaseLength(String(properties.href)));
      }
      resolutions += URL_RESOLUTIONS.get(tagName) ?? 0;
      if (tagName === 'input' && properties.list !== undefined) {
        listInputs.push({
          copies: properties.multiple ? 4 : 1,
          link: properties.type === 'email' || properties.type === 'url',
        });
      }
      if (tagName === 'u' || tagName === 'ins' || tagName === 'q') nodes += 2;
      if (tagName === 'li' || tagName === 'dt' || tagName === 'dd') nodes++;
      if (tagName === 'span' && ('dataUserId' in properties || 'dataCommentPerson' in properties))
        nodes++;
    }
    if (ownDatalist) openDatalists.push(ownDatalist);
    if ('children' in node) {
      for (const child of node.children) walk(child, grid);
    }
    if (ownDatalist) datalists.push(openDatalists.pop() ?? ownDatalist);
    if (ownTable) nodes += ownTable.projectedNodes();
    if (node.type === 'element' && node.tagName === 'option') {
      const value = String(node.properties.value ?? '');
      const label = String(node.properties.label ?? '');
      const breaksAdded = TEXT_BREAKS_PER_ELEMENT * (elements - startElements - 1);
      const characters = textLength - startText + breaksAdded + value.length + label.length;
      const breaks = textBreaks - startBreaks + breaksAdded + lineBreaks(value) + lineBreaks(label);
      for (const list of openDatalists) {
        list.characters.add(characters);
        list.breaks.add(breaks);
      }
    }
  }

  walk(root);
  let copied = baseLength === undefined ? 0 : resolutions * baseLength;
  for (const { copies, link } of listInputs) {
    let characters = 0;
    let breaks = 0;
    for (const list of datalists) {
      characters = Math.max(characters, list.characters.sum(copies));
      breaks = Math.max(breaks, list.breaks.sum(copies));
    }
    nodes += 2 * breaks + (link ? LINK_COPY_NODES * copies : 1);
    if (!link) {
      copied += characters + TEXT_COPY_SEPARATORS * copies;
    } else if (baseLength === undefined) {
      copied += 2 * characters + LINK_COPY_SEPARATORS * copies;
    } else {
      const resolved =
        PERCENT_ENCODED_PER_CODE_UNIT * characters + (baseLength + RESOLVED_URL_SLACK) * copies;
      copied += 2 * resolved + LINK_COPY_SEPARATORS * copies;
    }
  }
  if (nodes + (notion ? splits : 0) > 24_576) {
    throw new HtmlConversionLimitError('24,576 projected nodes after HTML conversion');
  }
  if (copied > 5_242_880) {
    throw new HtmlConversionLimitError(
      '5,242,880 characters copied into links and form fields from <base> and <datalist>',
    );
  }
}

export function boundedHtmlFragment(html: string): Root {
  const parser = BoundedParser.getFragmentParser<DefaultTreeAdapterMap>(null, {
    treeAdapter: boundedAdapter(),
    scriptingEnabled: false,
    sourceCodeLocationInfo: false,
  });
  parser.tokenizer.write(html, true);
  const fragment = parser.getFragment();
  checkAttachedDepth(fragment, 0);
  const tree = fromParse5(fragment);
  if (tree.type !== 'root') throw new TypeError('Expected an HTML fragment');
  checkExpansion(tree);
  return tree;
}
