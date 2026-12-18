import { createHash } from 'node:crypto';

export const TITLE_RENDERER_ID = '/@slidev/title-renderer.md';
export const TITLE_RENDERER_SETUP = [
  "import { useSlideContext } from '@slidev/client/context.ts'",
  "import { computed } from 'vue'",
  'const props = defineProps<{ no?: number | string }>()',
  'const { $page } = useSlideContext()',
  'const no = computed(() => +(props.no ?? $page.value))',
].join('\n');

const NODE = { ELEMENT: 1, TEXT: 2, COMMENT: 3, ATTRIBUTE: 6, DIRECTIVE: 7 };
const TAG = { ELEMENT: 0, COMPONENT: 1, TEMPLATE: 3 };
// WARN: must admit the same fence languages and ranges as admission in packages/desktop/src/main/slides-preview/admission.ts.
const FENCE_LANGUAGES = new Set([
  '',
  'text',
  'plaintext',
  'js',
  'javascript',
  'ts',
  'typescript',
  'jsx',
  'tsx',
  'html',
  'css',
  'json',
  'yaml',
  'yml',
  'md',
  'markdown',
  'bash',
  'shell',
  'sh',
  'sql',
  'python',
  'py',
  'rust',
  'rs',
  'go',
  'java',
  'cpp',
  'c',
  'csharp',
  'cs',
  'diff',
  'mermaid',
]);
const FENCE_INFO = /^(\S*)(?:[ \t]+(\S+))?$/;
const FENCE_RANGES = /^\{(?:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*|all|none)\}$/;
const BOUND_RANGES = /^\[(?:"[\w*,|-]*"(?:,"[\w*,|-]*")*)?\]$/;
const DENIED_ELEMENTS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'template',
  'slot',
  'component',
  'textarea',
  'select',
  'button',
  'frame',
  'frameset',
  'noscript',
  'portal',
  'foreignobject',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'use',
]);
const URL_ATTRIBUTES = new Set([
  'action',
  'archive',
  'background',
  'cite',
  'classid',
  'codebase',
  'data',
  'dynsrc',
  'formaction',
  'href',
  'icon',
  'longdesc',
  'lowsrc',
  'manifest',
  'ping',
  'poster',
  'profile',
  'src',
  'srcset',
  'to',
  'usemap',
  'xlink:href',
  'xml:base',
]);
const PROJECTED_IMAGE = /^\/(?![/@]|__)[^?#\s\\]*\.(?:png|jpe?g|gif|webp|avif)$/i;
const LZ_BASE64 = /^[A-Za-z0-9+/=]*$/;
const TITLE_BRANCH_OPENING = /^<template v-(?:else-)?if="no === ([1-9]\d*)">$/m;

function webAddress(value) {
  try {
    return ['http:', 'https:', 'mailto:'].includes(
      new URL(value, 'https://slides.invalid').protocol,
    );
  } catch {
    return false;
  }
}

const clickCount = (value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 256;
const clickAttributes = { at: clickCount, depth: clickCount, every: clickCount };
const COMPONENT_ATTRIBUTES = new Map([
  ['CodeBlockWrapper', { title: (value) => value === '' }],
  ['KaTexBlockWrapper', {}],
  ['Mermaid', { 'code-lz': (value) => LZ_BASE64.test(value) }],
  [
    'Link',
    {
      to: (value) => /^(?:\d+|[./#][\s\S]*)$/.test(value) && webAddress(value),
      title: (value) => !value.includes('<'),
    },
  ],
  ['v-click', clickAttributes],
  ['v-clicks', clickAttributes],
  ['v-after', clickAttributes],
]);
const BOUND_RANGE_COMPONENTS = new Set(['CodeBlockWrapper', 'KaTexBlockWrapper']);

export class SlideCompileRefusal extends Error {
  constructor(reasons, titleSlide) {
    super(`Slide preview refused: ${reasons.join(', ')}`);
    this.name = 'SlideCompileRefusal';
    this.reasons = reasons;
    this.titleSlide = titleSlide;
  }
}

export function admittedFenceInfo(info) {
  const match = FENCE_INFO.exec(info.trim());
  if (!match || !FENCE_LANGUAGES.has(match[1])) return false;
  return match[2] === undefined || (match[1] !== 'mermaid' && FENCE_RANGES.test(match[2]));
}

function enclosingTitleSlide(tokens, index) {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const { type, content } = tokens[cursor];
    const branch = type === 'html_block' && TITLE_BRANCH_OPENING.exec(content);
    if (branch) return Number(branch[1]);
  }
  return undefined;
}

export function restrictSlideMarkdown(md) {
  md.block.ruler.disable('snippet_import');
  const fence = md.renderer.rules.fence;
  md.renderer.rules.fence = async (tokens, index, options, env, renderer) => {
    if (!admittedFenceInfo(tokens[index].info))
      throw new SlideCompileRefusal(['fence'], enclosingTitleSlide(tokens, index));
    return fence(tokens, index, options, env, renderer);
  };
}

export function slideModuleProfile(id, slides) {
  if (id === TITLE_RENDERER_ID) return 'title';
  const match = /__slidev_([1-9]\d*)\.md$/.exec(id);
  const slide = match ? slides[Number(match[1]) - 1] : undefined;
  return slide && id === `${slide.source.filepath}__slidev_${match[1]}.md` ? 'slide' : undefined;
}

const markdownModule = (id) => id.endsWith('.md') || id.split('?', 1)[0].endsWith('.md');

function attributeRefusal(tag, tagType, name, value) {
  if (tagType === TAG.COMPONENT) {
    const admitted = COMPONENT_ATTRIBUTES.get(tag)?.[name];
    return admitted?.(value ?? '') ? undefined : `attribute:${tag}`;
  }
  const lower = name.toLowerCase();
  if (lower.startsWith('on') || lower === 'is') return `attribute:${tag}`;
  if (!URL_ATTRIBUTES.has(lower)) return undefined;
  if (tag === 'a' && lower === 'href' && webAddress(value ?? '')) return undefined;
  if (tag === 'img' && lower === 'src' && PROJECTED_IMAGE.test(value ?? '')) return undefined;
  return `url:${tag}`;
}

function directiveAdmitted(node, prop) {
  return (
    prop.modifiers.length === 0 &&
    prop.name === 'bind' &&
    BOUND_RANGE_COMPONENTS.has(node.tag) &&
    prop.arg?.isStatic === true &&
    prop.arg.content === 'ranges' &&
    BOUND_RANGES.test(prop.exp?.content ?? '')
  );
}

function slotTemplate(node) {
  const [slot, ...rest] = node.props;
  return (
    node.tag === 'template' &&
    rest.length === 0 &&
    slot?.type === NODE.DIRECTIVE &&
    slot.name === 'slot' &&
    slot.modifiers.length === 0 &&
    slot.arg?.isStatic === true &&
    slot.exp?.content === 'slotProps'
  );
}

function titleBranch(node) {
  const [branch, ...rest] = node.props;
  return (
    node.tag === 'template' &&
    rest.length === 0 &&
    branch?.type === NODE.DIRECTIVE &&
    (branch.name === 'if' || branch.name === 'else-if') &&
    branch.modifiers.length === 0 &&
    !branch.arg &&
    /^no === [1-9]\d*$/.test(branch.exp?.content ?? '')
  );
}

function templateRefusals(children, profile) {
  const refusals = [];
  const element = (node, titleRoot) => {
    if (titleRoot) {
      if (!titleBranch(node)) refusals.push(`title:${node.tag}`);
      return;
    }
    if (slotTemplate(node)) return;
    const admitted =
      (node.tagType === TAG.ELEMENT && !DENIED_ELEMENTS.has(node.tag.toLowerCase())) ||
      (node.tagType === TAG.COMPONENT && COMPONENT_ATTRIBUTES.has(node.tag));
    if (!admitted) refusals.push(`element:${node.tag}`);
    for (const prop of node.props) {
      if (prop.type === NODE.ATTRIBUTE) {
        const refusal = attributeRefusal(node.tag, node.tagType, prop.name, prop.value?.content);
        if (refusal) refusals.push(refusal);
      } else if (!directiveAdmitted(node, prop)) refusals.push(`directive:${node.tag}`);
    }
  };
  const walk = (nodes, titleRoot) => {
    for (const node of nodes) {
      if (node.type === NODE.TEXT || node.type === NODE.COMMENT) continue;
      if (node.type !== NODE.ELEMENT) {
        refusals.push(`node:${node.type}`);
        continue;
      }
      element(node, titleRoot);
      walk(node.children, false);
    }
  };
  walk(children, profile === 'title');
  return refusals;
}

export function refusedTitleSlide(code, { compiler, filename, templateParseOptions }) {
  const { descriptor } = compiler.parse(code, {
    filename,
    ignoreEmpty: false,
    templateParseOptions,
  });
  const wrapper = descriptor.template?.ast?.children.find((node) => node.type === NODE.ELEMENT);
  for (const branch of wrapper?.children ?? []) {
    if (branch.type !== NODE.ELEMENT || !titleBranch(branch)) continue;
    if (templateRefusals(branch.children, 'slide').length)
      return Number(/\d+$/.exec(branch.props[0].exp.content)[0]);
  }
  return undefined;
}

export function gateSlideSfc(code, { compiler, filename, templateParseOptions, profile }) {
  const { descriptor, errors } = compiler.parse(code, {
    filename,
    ignoreEmpty: false,
    templateParseOptions,
  });
  if (errors.length) return ['sfc'];
  const { template, scriptSetup } = descriptor;
  if (!template || !scriptSetup) return ['structure'];
  const refusals = [];
  if (descriptor.script || descriptor.styles.length || descriptor.customBlocks.length)
    refusals.push('block');
  const opening = profile === 'title' ? '<script setup lang="ts">' : '<script setup>';
  const setupTag = /^<script setup.*>/m.exec(code);
  const templatePart = setupTag ? code.slice(0, setupTag.index) : '';
  if (
    setupTag?.[0] !== opening ||
    setupTag.index + opening.length !== scriptSetup.loc.start.offset ||
    templatePart.indexOf('<template>') + '<template>'.length !== template.loc.start.offset ||
    templatePart.lastIndexOf('</template>') !== template.loc.end.offset ||
    Object.keys(template.attrs).length !== 0 ||
    JSON.stringify(scriptSetup.attrs) !==
      JSON.stringify(profile === 'title' ? { setup: true, lang: 'ts' } : { setup: true })
  )
    refusals.push('wrapper');
  if (scriptSetup.content.trim() !== (profile === 'title' ? TITLE_RENDERER_SETUP : ''))
    refusals.push('script');
  const root = template.ast?.children.filter(
    (node) => node.type !== NODE.TEXT || node.content.trim() !== '',
  );
  const [wrapper] = root ?? [];
  if (
    root?.length !== 1 ||
    wrapper.type !== NODE.ELEMENT ||
    wrapper.tag !== 'div' ||
    wrapper.tagType !== TAG.ELEMENT ||
    wrapper.props.length !== 0
  )
    return [...refusals, 'root'];
  return [...refusals, ...templateRefusals(wrapper.children, profile)];
}

export function createSlideCompileGate(options, report) {
  let vue;
  let pending = Promise.resolve();
  const sourceIds = () =>
    options.data.slides.map((slide, index) => `${slide.source.filepath}__slidev_${index + 1}.md`);
  const checkDeck = async (server) => {
    const { entry, slides } = options.data;
    const digest = createHash('sha256').update(entry.raw).digest('hex');
    const ids = [...sourceIds(), TITLE_RENDERER_ID];
    const urls = await Promise.all(
      ids.map(async (id, index) => {
        const module = server.moduleGraph.getModuleById(id);
        if (module) {
          server.moduleGraph.invalidateModule(module);
          return module.url;
        }
        if (id === TITLE_RENDERER_ID) return id;
        await server.transformRequest(`/@slidev/slides/${index + 1}/md`);
        const slide = server.moduleGraph.getModuleById(id);
        if (!slide) throw new Error('Slidev did not register the slide module');
        return slide.url;
      }),
    );
    const refusals = await Promise.all(
      urls.map((url) =>
        server.transformRequest(url).then(
          () => undefined,
          (error) => (error instanceof SlideCompileRefusal ? error : undefined),
        ),
      ),
    );
    const title = refusals.pop();
    const body = refusals.findIndex(Boolean);
    const refused = [
      ...(body === -1 ? [] : [body]),
      ...(title ? [(title.titleSlide ?? 1) - 1] : []),
    ];
    if (!refused.length) return { digest, refusal: null };
    return { digest, refusal: { sourceIndex: slides[Math.min(...refused)]?.source.index ?? 0 } };
  };
  const check = (server) => {
    const run = pending.then(() => checkDeck(server));
    pending = run.catch(() => undefined);
    return run;
  };
  const plugin = {
    name: 'ok:slide-sfc-gate',
    configResolved(config) {
      vue = config.plugins.find((candidate) => candidate.name === 'vite:vue');
      if (!vue) throw new Error('The slide compile gate needs the Vue plugin');
    },
    transform(code, id) {
      if (!markdownModule(id)) return null;
      const profile = slideModuleProfile(id, options.data.slides);
      if (!profile) throw new SlideCompileRefusal(['module']);
      const { compiler, template } = vue.api.options;
      const refusals = gateSlideSfc(code, {
        compiler,
        filename: id,
        templateParseOptions: template?.compilerOptions,
        profile,
      });
      if (refusals.length)
        throw new SlideCompileRefusal(
          refusals,
          profile === 'title'
            ? refusedTitleSlide(code, {
                compiler,
                filename: id,
                templateParseOptions: template?.compilerOptions,
              })
            : undefined,
        );
      return null;
    },
    async handleHotUpdate({ file, server }) {
      if (file === options.data.entry.filepath) report(await check(server));
    },
  };
  return { plugin, check };
}
