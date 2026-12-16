const SCALAR_VERSION = '1.75.0';

export const SCALAR = {
  script: `https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_VERSION}/dist/browser/standalone.js`,
  integrity: 'sha384-xgelKlDcc+BYp0O+ZYzFesLnWCgGpEbXVVZWNQT6WyZYygN01tbEMygnjPXb5OPI',
} as const;

export const API_DOCS_LAYOUT_CSS = `
.scalar-app .section-column:empty {
  display: none;
}
@container references-container (width > 900px) {
  .scalar-app .markdown table {
    table-layout: auto;
  }
  .scalar-app .markdown td,
  .scalar-app .markdown th {
    word-break: normal;
  }
  .scalar-app .markdown td code {
    white-space: nowrap;
  }
}
`;
