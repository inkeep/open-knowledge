import { publicApiSpecification } from './public-api/openapi-reference.ts';
import { publicApiOpenApiDocument } from './public-api-openapi.generated.ts';

export { inlineSharedComponents } from './openapi-components.ts';
export { apiReferenceView } from './public-api/openapi-reference.ts';
export { publicApiOpenApiDocument };

export const apiDocsSpecification = publicApiSpecification(publicApiOpenApiDocument);
export const currentHostApiDocsSpecification = { ...apiDocsSpecification, servers: [{ url: '/' }] };
