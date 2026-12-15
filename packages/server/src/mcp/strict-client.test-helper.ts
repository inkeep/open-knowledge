import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';

export function jsonSchemaValidator(schema: Record<string, unknown>) {
  return new AjvJsonSchemaValidator().getValidator(schema);
}

export function clientValidator(schema: unknown) {
  const normalized = normalizeObjectSchema(schema as never);
  if (!normalized) throw new Error('the schema did not normalize to an object');
  return jsonSchemaValidator(
    toJsonSchemaCompat(normalized, { strictUnions: true, pipeStrategy: 'output' }) as Record<
      string,
      unknown
    >,
  );
}
