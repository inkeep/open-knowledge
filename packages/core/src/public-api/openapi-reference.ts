import { fromMarkdown } from 'mdast-util-from-markdown';
import remarkGfm from 'remark-gfm';
import { unified } from 'unified';
import { SKIP, visitMdastNodes } from '../markdown/mdast-visit.ts';
import { FILE_TRANSFER_IMPORT_ROUTES } from './file-transfer-routes.ts';
import {
  COMPONENT_SCHEMA_REF,
  isUnlistedCatchAll,
  UNLISTED_STATUS_DESCRIPTION,
  UNLISTED_STATUS_RANGES,
  unlistedAnswersGuide,
} from './openapi-unlisted.ts';

type JsonRecord = Record<string, unknown>;

interface TagGroup {
  readonly name: string;
  readonly tags: readonly string[];
}

interface Operation extends JsonRecord {
  responses: JsonRecord;
}

interface ReferenceDocument extends JsonRecord {
  paths: Record<string, JsonRecord>;
  components: JsonRecord & { schemas: Record<string, JsonRecord> };
  tags: JsonRecord[];
  'x-tagGroups': TagGroup[];
}

const ERRORS_GUIDE_TAG = 'Errors and limits';

export const MACHINE_DOCUMENT_NOTE =
  'To generate a client or validate responses, use the OpenAPI document at [`/v1/openapi.json`](/v1/openapi.json).';

const MODELS_TAG_GROUP = 'Models';

const AREA_MODEL_TAGS: Readonly<Record<string, string>> = {
  Me: 'Account models',
  Workspaces: 'Workspace models',
  Brains: 'Brain models',
  'Skill registry': 'Skill registry models',
};

const SHARED_MODELS_TAG = 'Shared models';

const ERROR_MODELS_TAG = 'Error models';

const MODEL_TAG_ORDER = [...Object.values(AREA_MODEL_TAGS), SHARED_MODELS_TAG, ERROR_MODELS_TAG];

const VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'const',
  'default',
  'enum',
  'example',
  'examples',
]);

const UNION_KEYWORDS = ['oneOf', 'anyOf'] as const;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTagGroup(value: unknown): value is TagGroup {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === 'string')
  );
}

function referenceDocumentOf(document: unknown): ReferenceDocument {
  const copy: unknown = structuredClone(document);
  if (
    !isRecord(copy) ||
    !isRecord(copy.paths) ||
    !Object.values(copy.paths).every(isRecord) ||
    !isRecord(copy.components) ||
    !isRecord(copy.components.schemas) ||
    !Object.values(copy.components.schemas).every(isRecord) ||
    !Array.isArray(copy.tags) ||
    !copy.tags.every(isRecord) ||
    !Array.isArray(copy['x-tagGroups']) ||
    !copy['x-tagGroups'].every(isTagGroup)
  )
    throw new Error('The API reference needs an OpenAPI document with tags, tag groups and models');
  return copy as ReferenceDocument;
}

function isOperation(value: unknown): value is Operation {
  return isRecord(value) && isRecord(value.responses);
}

function operationsOf(document: ReferenceDocument): Operation[] {
  return Object.values(document.paths).flatMap((item) => Object.values(item).filter(isOperation));
}

const WHOLE_BRAIN_IMPORT_PATHS: ReadonlySet<string> = new Set(
  Object.values(FILE_TRANSFER_IMPORT_ROUTES).map(({ path }) => path),
);

function withoutContentSource(operation: Operation | undefined): void {
  const body = isRecord(operation?.requestBody) ? operation.requestBody.content : undefined;
  const schema =
    isRecord(body) && isRecord(body['application/json'])
      ? body['application/json'].schema
      : undefined;
  if (isRecord(schema) && isRecord(schema.properties)) delete schema.properties.contentSource;
  const meta = operation?.['x-openknowledge'];
  const mcp = isRecord(meta) ? meta.mcp : undefined;
  if (!isRecord(mcp) || !Array.isArray(mcp.omit)) return;
  const omit = mcp.omit.filter((field) => field !== 'contentSource');
  if (omit.length === 0) delete mcp.omit;
  else mcp.omit = omit;
}

function referencedComponent(
  document: ReferenceDocument,
  ref: string,
): { kind: string; name: string; node: unknown } | undefined {
  const match = /^#\/components\/([^/]+)\/([^/]+)$/.exec(ref);
  if (match === null) return undefined;
  const [, kind = '', name = ''] = match;
  const components = document.components[kind];
  return { kind, name, node: isRecord(components) ? components[name] : undefined };
}

function componentsReachedFrom(document: ReferenceDocument, roots: unknown) {
  const models = new Set<string>();
  const visited = new Set<string>();
  const pending: unknown[] = [roots];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) pending.push(...node);
    else if (isRecord(node)) {
      const ref = typeof node.$ref === 'string' && !visited.has(node.$ref) ? node.$ref : undefined;
      const target = ref === undefined ? undefined : referencedComponent(document, ref);
      if (ref !== undefined && target !== undefined) {
        visited.add(ref);
        if (target.kind === 'schemas') models.add(target.name);
        pending.push(target.node);
      }
      for (const [key, value] of Object.entries(node))
        if (!VALUE_KEYWORDS.has(key)) pending.push(value);
    }
  }
  return { models, refs: visited };
}

export function publicApiSpecification(document: unknown): JsonRecord {
  const spec = referenceDocumentOf(document);
  for (const path of Object.keys(spec.paths))
    if (path.startsWith('/v1/brains/{brainId}/folder-sync/') || WHOLE_BRAIN_IMPORT_PATHS.has(path))
      delete spec.paths[path];
  withoutContentSource(
    operationsOf(spec).find(({ operationId }) => operationId === 'brains_create'),
  );
  spec.tags = spec.tags.filter(({ name }) => name !== 'folder_sync');
  spec['x-tagGroups'] = spec['x-tagGroups'].map((group) => ({
    ...group,
    tags: group.tags.filter((tag) => tag !== 'folder_sync'),
  }));
  const { refs } = componentsReachedFrom(spec, spec.paths);
  for (const [kind, entries] of Object.entries(spec.components)) {
    if (kind === 'securitySchemes' || !isRecord(entries)) continue;
    for (const name of Object.keys(entries))
      if (!refs.has(`#/components/${kind}/${name}`)) delete entries[name];
  }
  return spec;
}

function modelTagsByUse(document: ReferenceDocument): Map<string, string> {
  const groupOfTag = new Map(
    document['x-tagGroups'].flatMap(({ name, tags }) => tags.map((tag) => [tag, name] as const)),
  );
  const areasOf = new Map<string, Set<string>>();
  const inErrors = new Set<string>();
  for (const operation of operationsOf(document)) {
    const [firstTag] = Array.isArray(operation.tags) ? operation.tags : [];
    const area = typeof firstTag === 'string' ? groupOfTag.get(firstTag) : undefined;
    const responses = Object.entries(operation.responses);
    const succeeded = responses.filter(([status]) => status.startsWith('2'));
    const failed = responses.filter(([status]) => /^[45]/.test(status));
    const used = [operation.parameters, operation.requestBody, ...succeeded.map(([, r]) => r)];
    for (const model of componentsReachedFrom(document, used).models) {
      const areas = areasOf.get(model) ?? new Set<string>();
      areas.add(area ?? '');
      areasOf.set(model, areas);
    }
    for (const model of componentsReachedFrom(
      document,
      failed.map(([, r]) => r),
    ).models)
      inErrors.add(model);
  }
  return new Map(
    Object.keys(document.components.schemas).map((model) => {
      const areas = areasOf.get(model);
      if (areas === undefined)
        return [model, inErrors.has(model) ? ERROR_MODELS_TAG : SHARED_MODELS_TAG];
      const [only, ...others] = areas;
      const tag = others.length === 0 && only !== undefined ? AREA_MODEL_TAGS[only] : undefined;
      return [model, tag ?? SHARED_MODELS_TAG];
    }),
  );
}

function groupModelsByArea(document: ReferenceDocument): void {
  const tags = modelTagsByUse(document);
  for (const [model, tag] of tags) {
    const schema = document.components.schemas[model];
    if (schema !== undefined) schema['x-tags'] = [tag];
  }
  const used = new Set(tags.values());
  const modelTags = MODEL_TAG_ORDER.filter((tag) => used.has(tag));
  document.tags.push(...modelTags.map((name) => ({ name })));
  document['x-tagGroups'].push({ name: MODELS_TAG_GROUP, tags: modelTags });
}

function withoutCatchAlls(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutCatchAlls);
  if (!isRecord(node)) return node;
  const out: JsonRecord = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      VALUE_KEYWORDS.has(key) ? value : withoutCatchAlls(value),
    ]),
  );
  for (const keyword of UNION_KEYWORDS) {
    const branches = out[keyword];
    if (!Array.isArray(branches)) continue;
    const listed = branches.filter((branch) => !isUnlistedCatchAll(branch));
    if (listed.length === branches.length) continue;
    if (listed.length === 0) throw new Error(`A ${keyword} lists nothing but catch-alls`);
    const [only] = listed;
    if (listed.length > 1 || !isRecord(only)) {
      out[keyword] = listed;
      continue;
    }
    const { [keyword]: _branches, ...union } = out;
    return { ...only, ...union };
  }
  return out;
}

function removeUnlistedCatchAlls(document: ReferenceDocument): void {
  document.paths = withoutCatchAlls(document.paths) as ReferenceDocument['paths'];
  document.components = withoutCatchAlls(document.components) as ReferenceDocument['components'];
}

function isUnlistedStatusResponse(document: ReferenceDocument, response: unknown): boolean {
  const resolved =
    isRecord(response) && typeof response.$ref === 'string'
      ? referencedComponent(document, response.$ref)?.node
      : response;
  return isRecord(resolved) && resolved.description === UNLISTED_STATUS_DESCRIPTION;
}

function removeUnlistedStatuses(document: ReferenceDocument): void {
  for (const { responses } of operationsOf(document))
    for (const range of UNLISTED_STATUS_RANGES)
      if (isUnlistedStatusResponse(document, responses[range])) delete responses[range];
  const shared = document.components.responses;
  if (!isRecord(shared)) return;
  for (const [name, response] of Object.entries(shared)) {
    if (!isUnlistedStatusResponse(document, response)) continue;
    const { [name]: _response, ...rest } = shared;
    const others = { ...document, components: { ...document.components, responses: rest } };
    if (!refersTo(others, `#/components/responses/${name}`)) delete shared[name];
  }
}

function refersTo(node: unknown, ref: string): boolean {
  const pending: unknown[] = [node];
  while (pending.length > 0) {
    const next = pending.pop();
    if (Array.isArray(next)) pending.push(...next);
    else if (isRecord(next)) {
      if (next.$ref === ref) return true;
      pending.push(...Object.values(next));
    }
  }
  return false;
}

function narrowedModel(branch: unknown): string | undefined {
  const [model] = isRecord(branch) && Array.isArray(branch.allOf) ? branch.allOf : [];
  return isRecord(model) &&
    Object.keys(model).length === 1 &&
    typeof model.$ref === 'string' &&
    model.$ref.startsWith(COMPONENT_SCHEMA_REF)
    ? model.$ref.slice(COMPONENT_SCHEMA_REF.length)
    : undefined;
}

function titleBranchesBy(schema: unknown): void {
  for (const keyword of UNION_KEYWORDS) {
    const branches = isRecord(schema) ? schema[keyword] : undefined;
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const model = narrowedModel(branch);
      if (model !== undefined && isRecord(branch) && !isUnlistedCatchAll(branch))
        branch.title ??= model;
    }
  }
}

function titleNarrowedErrorBranches(document: ReferenceDocument): void {
  for (const { responses } of operationsOf(document))
    for (const [status, response] of Object.entries(responses)) {
      if (!/^[45]/.test(status)) continue;
      const resolved =
        isRecord(response) && typeof response.$ref === 'string'
          ? referencedComponent(document, response.$ref)?.node
          : response;
      const content = isRecord(resolved) ? resolved.content : undefined;
      if (!isRecord(content)) continue;
      for (const media of Object.values(content))
        titleBranchesBy(isRecord(media) ? media.schema : undefined);
    }
}

function tagSlug(tag: string): string {
  return tag
    .trim()
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replaceAll(/[\s_-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');
}

function referenceModelAnchor(document: ReferenceDocument, model: string): string {
  const schema = document.components.schemas[model];
  if (schema === undefined) throw new Error(`The API reference publishes no ${model} model`);
  const [tag] = Array.isArray(schema['x-tags']) ? schema['x-tags'] : [];
  return typeof tag === 'string' ? `#tag/${tagSlug(tag)}/models/${model}` : `#models/${model}`;
}

function describeUnlistedAnswers(document: ReferenceDocument): void {
  const guide = document.tags.find(({ name }) => name === ERRORS_GUIDE_TAG);
  if (guide === undefined || typeof guide.description !== 'string')
    throw new Error(`No ${ERRORS_GUIDE_TAG} guide to describe unlisted errors in`);
  const written = unlistedAnswersGuide((model) => referenceModelAnchor(document, model));
  guide.description = `${guide.description}\n\n${written}`;
}

function pointAtMachineDocument(document: ReferenceDocument): void {
  const { info } = document;
  if (!isRecord(info) || typeof info.description !== 'string')
    throw new Error('The API reference needs an overview to point at the OpenAPI document from');
  info.description = `${info.description}\n\n${MACHINE_DOCUMENT_NOTE}`;
}

function operationAnchors(document: ReferenceDocument): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const [path, item] of Object.entries(document.paths))
    for (const [method, operation] of Object.entries(item)) {
      if (!isOperation(operation) || typeof operation.operationId !== 'string') continue;
      const [tag] = Array.isArray(operation.tags) ? operation.tags : [];
      if (typeof tag === 'string')
        anchors.set(operation.operationId, `#tag/${tagSlug(tag)}/${method.toUpperCase()}${path}`);
    }
  return anchors;
}

const descriptionSyntax = unified().use(remarkGfm).freeze().data();

function linkedMentions(text: string, anchors: ReadonlyMap<string, string>): string {
  const tree = fromMarkdown(text, {
    extensions: descriptionSyntax.micromarkExtensions ?? [],
    mdastExtensions: descriptionSyntax.fromMarkdownExtensions ?? [],
  });
  const mentions: { start: number; end: number; anchor: string }[] = [];
  visitMdastNodes(tree, (node) => {
    if (node.type === 'link' || node.type === 'linkReference' || node.type === 'definition')
      return SKIP;
    if (node.type !== 'inlineCode') return undefined;
    const anchor = anchors.get(node.value);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (anchor !== undefined && start !== undefined && end !== undefined)
      mentions.push({ start, end, anchor });
    return undefined;
  });
  return mentions.reduceRight(
    (linked, { start, end, anchor }) =>
      `${linked.slice(0, start)}[${linked.slice(start, end)}](${anchor})${linked.slice(end)}`,
    text,
  );
}

function linkedDescriptions(node: unknown, anchors: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(node)) return node.map((item) => linkedDescriptions(item, anchors));
  if (!isRecord(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (VALUE_KEYWORDS.has(key)) return [key, value];
      if (key === 'description' && typeof value === 'string')
        return [key, linkedMentions(value, anchors)];
      return [key, linkedDescriptions(value, anchors)];
    }),
  );
}

function linkOperationMentions(document: ReferenceDocument): void {
  const anchors = operationAnchors(document);
  Object.assign(document, linkedDescriptions(document, anchors));
}

function sortModels(document: ReferenceDocument): void {
  document.components.schemas = Object.fromEntries(
    Object.entries(document.components.schemas).sort(([a], [b]) => a.localeCompare(b, 'en')),
  );
}

export function apiReferenceView(document: unknown): JsonRecord {
  const view = referenceDocumentOf(document);
  view.servers = [{ url: '/' }];
  groupModelsByArea(view);
  titleNarrowedErrorBranches(view);
  removeUnlistedCatchAlls(view);
  removeUnlistedStatuses(view);
  describeUnlistedAnswers(view);
  pointAtMachineDocument(view);
  linkOperationMentions(view);
  sortModels(view);
  return view;
}
