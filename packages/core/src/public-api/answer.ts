export function isPublicApiAnswerObject(answer: unknown): answer is Record<string, unknown> {
  return typeof answer === 'object' && answer !== null && !Array.isArray(answer);
}

export interface PublicApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export function isPublicApiErrorBody(answer: unknown): answer is PublicApiErrorBody {
  return (
    isPublicApiAnswerObject(answer) &&
    typeof answer.code === 'string' &&
    typeof answer.message === 'string'
  );
}

function fillingAt(value: unknown, segments: readonly string[]): unknown {
  const [segment, ...rest] = segments;
  if (segment === undefined) return value;
  if (segment === '[]') {
    return Array.isArray(value) ? value.map((item) => fillingAt(item, rest)) : value;
  }
  if (!isPublicApiAnswerObject(value)) return value;
  if (segment === '*') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, fillingAt(entry, rest)]),
    );
  }
  if (rest.length === 0) return segment in value ? value : { ...value, [segment]: null };
  return segment in value ? { ...value, [segment]: fillingAt(value[segment], rest) } : value;
}

export function nullFilledIn(...paths: readonly string[]): (answer: unknown) => unknown {
  const parsed = paths.map((path) => path.replaceAll('[]', '.[]').split('.'));
  return (answer) => parsed.reduce(fillingAt, answer);
}
