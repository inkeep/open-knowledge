export const COMPONENT_SCHEMA_REF = '#/components/schemas/';

export const ERROR_BODY_MODEL = 'ErrorBody';

export const ERROR_BODY_REF = `${COMPONENT_SCHEMA_REF}${ERROR_BODY_MODEL}`;

export const PROBLEM_MODEL = 'Problem';

export const UNLISTED_STATUS_RANGES = ['4XX', '5XX'] as const;

export const UNLISTED_ERROR_DESCRIPTION =
  'An error this operation does not list, such as a code a later release added. A code the operation lists always matches its own schema.';

export const UNLISTED_STATUS_DESCRIPTION =
  'An error at a status this operation does not list, such as one a later release added. Handle it by its HTTP status and retry only after `Retry-After`.';

export function unlistedAnswersGuide(modelAnchor: (model: string) => string): string {
  const link = (model: string) => `[${model}](${modelAnchor(model)})`;
  return [
    '### Unlisted errors',
    `An operation can answer with an error code, problem type or status it does not list, such as one a later release added. Such an error has the shape of ${link(ERROR_BODY_MODEL)}, or of ${link(PROBLEM_MODEL)} for an \`application/problem+json\` error. Handle it by its HTTP status and its \`code\` or \`type\`, and retry it only if the response includes \`Retry-After\`.`,
  ].join('\n\n');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function excludesListed(member: unknown, property: 'code' | 'type'): boolean {
  if (!isRecord(member) || Object.keys(member).length !== 1 || !isRecord(member.not)) return false;
  const { properties } = member.not;
  const listed = isRecord(properties) ? properties[property] : undefined;
  return isRecord(listed) && Array.isArray(listed.enum);
}

export function excludesListedCodes(member: unknown): boolean {
  return excludesListed(member, 'code');
}

function excludesListedTypes(member: unknown): boolean {
  return excludesListed(member, 'type');
}

function isComponentSchemaRef(node: unknown): boolean {
  return (
    isRecord(node) &&
    Object.keys(node).length === 1 &&
    typeof node.$ref === 'string' &&
    node.$ref.startsWith(COMPONENT_SCHEMA_REF)
  );
}

export function isUnlistedCatchAll(node: unknown): boolean {
  if (!isRecord(node) || !Array.isArray(node.allOf)) return false;
  const [base, ...exclusions] = node.allOf;
  return (
    isComponentSchemaRef(base) &&
    exclusions.length > 0 &&
    exclusions.every((member) => excludesListedCodes(member) || excludesListedTypes(member))
  );
}
