import { openapi } from '@orpc/openapi';

export function bodyNamingAnyOf(fields: readonly [string, ...string[]]) {
  return openapi.spec((operation) => {
    const body = operation.requestBody;
    const media =
      body !== undefined && 'content' in body ? body.content['application/json'] : undefined;
    const schema = media !== undefined && 'schema' in media ? media.schema : undefined;
    if (body === undefined || !('content' in body) || typeof schema !== 'object' || schema === null)
      throw new Error(`${operation.operationId} has no JSON request body to require`);
    return {
      ...operation,
      requestBody: {
        ...body,
        required: true,
        content: {
          ...body.content,
          'application/json': {
            ...media,
            schema: { ...schema, anyOf: fields.map((field) => ({ required: [field] })) },
          },
        },
      },
    };
  });
}
