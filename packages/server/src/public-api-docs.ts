import { Hono } from 'hono';
import { API_DOCS_LAYOUT_CSS, SCALAR } from './api-docs-layout.ts';

const PUBLIC_OPENAPI_PATH = '/v1/openapi.json';
const PUBLIC_SWAGGER_PATH = '/v1/docs';
const PUBLIC_REFERENCE_OPENAPI_PATH = '/v1/docs/openapi.json';
const LOCAL_OPENAPI_PATH = '/v1/local/openapi.json';

export const PUBLIC_API_DOC_PATHS = [
  PUBLIC_OPENAPI_PATH,
  PUBLIC_SWAGGER_PATH,
  PUBLIC_REFERENCE_OPENAPI_PATH,
] as const;

const configuration = JSON.stringify({
  withDefaultFonts: false,
  showDeveloperTools: 'never',
  documentDownloadType: 'none',
  agent: { disabled: true },
  mcp: { disabled: true },
  customCss: `.scalar-app .generate-sdk-button, .scalar-app .selected-client-action { display: none; }${API_DOCS_LAYOUT_CSS}`,
});
const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenKnowledge API</title>
</head>
<body>
<script id="api-reference" data-url="${PUBLIC_REFERENCE_OPENAPI_PATH}" data-configuration='${configuration}'></script>
<script src="${SCALAR.script}" integrity="${SCALAR.integrity}" crossorigin="anonymous"></script>
</body>
</html>
`;
const contentSecurityPolicy = [
  "default-src 'none'",
  `script-src ${SCALAR.script}`,
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

let referenceDocument: Promise<unknown> | undefined;

async function loadReferenceDocument(): Promise<unknown> {
  const { apiReferenceView, apiDocsSpecification } = await import(
    '@inkeep/openknowledge-core/public-api-openapi'
  );
  return apiReferenceView(apiDocsSpecification);
}

export function createPublicApiDocs(): Hono {
  const app = new Hono();
  app.get(PUBLIC_OPENAPI_PATH, async (context) => {
    const { currentHostApiDocsSpecification } = await import(
      '@inkeep/openknowledge-core/public-api-openapi'
    );
    return context.json(currentHostApiDocsSpecification, 200, {
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    });
  });
  app.get(PUBLIC_REFERENCE_OPENAPI_PATH, async (context) => {
    referenceDocument ??= loadReferenceDocument();
    return context.json(await referenceDocument, 200, {
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    });
  });
  app.get(PUBLIC_SWAGGER_PATH, (context) =>
    context.html(page, 200, {
      'Cache-Control': 'public, max-age=300',
      'Content-Security-Policy': contentSecurityPolicy,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    }),
  );
  return app;
}

export function createLocalApiDocs(): Hono {
  const app = new Hono();
  app.get(LOCAL_OPENAPI_PATH, async (context) => {
    const { localApiOpenApiDocument } = await import(
      '@inkeep/openknowledge-core/local-api-openapi'
    );
    return context.json(localApiOpenApiDocument, 200, {
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    });
  });
  return app;
}
