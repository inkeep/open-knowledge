import { Hono } from 'hono';
import { API_DOCS_LAYOUT_CSS } from './api-docs-layout.ts';

const PUBLIC_OPENAPI_PATH = '/v1/openapi.json';
const PUBLIC_SWAGGER_PATH = '/v1/docs';
const PUBLIC_REFERENCE_OPENAPI_PATH = '/v1/docs/openapi.json';
const LOCAL_OPENAPI_PATH = '/v1/local/openapi.json';

export const PUBLIC_API_DOC_PATHS = [
  PUBLIC_OPENAPI_PATH,
  PUBLIC_SWAGGER_PATH,
  PUBLIC_REFERENCE_OPENAPI_PATH,
] as const;

const SCALAR_SCRIPT =
  'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.75.0/dist/browser/standalone.js';
const SCALAR_INTEGRITY = 'sha384-xgelKlDcc+BYp0O+ZYzFesLnWCgGpEbXVVZWNQT6WyZYygN01tbEMygnjPXb5OPI';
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
<script src="${SCALAR_SCRIPT}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous"></script>
</body>
</html>
`;
const contentSecurityPolicy = [
  "default-src 'none'",
  `script-src ${SCALAR_SCRIPT}`,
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
  const { apiReferenceView, publicApiOpenApiDocument } = await import(
    '@inkeep/openknowledge-core/public-api-openapi'
  );
  return apiReferenceView(publicApiOpenApiDocument);
}

export function createPublicApiDocs(): Hono {
  const app = new Hono();
  app.get(PUBLIC_OPENAPI_PATH, async (context) => {
    const { publicApiOpenApiDocument } = await import(
      '@inkeep/openknowledge-core/public-api-openapi'
    );
    return context.json(publicApiOpenApiDocument, 200, {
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
