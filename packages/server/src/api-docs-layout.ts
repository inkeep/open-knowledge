const SCALAR_VERSION = '1.75.0';

export const SCALAR = {
  script: `https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_VERSION}/dist/browser/standalone.js`,
  integrity: 'sha384-xgelKlDcc+BYp0O+ZYzFesLnWCgGpEbXVVZWNQT6WyZYygN01tbEMygnjPXb5OPI',
} as const;

export const API_DOCS_LAYOUT_CSS = `
.scalar-app .markdown :not(pre) > code {
  background: color-mix(in srgb, var(--scalar-color-accent) 10%, transparent);
  border: 0;
  box-shadow: none;
  border-radius: var(--scalar-radius);
  padding: 0.05em 0.35em;
  font-size: 0.88em;
  color: var(--scalar-color-1);
}
.scalar-app .markdown a {
  color: var(--scalar-color-accent);
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--scalar-color-accent) 45%, transparent);
  text-underline-offset: 2px;
}
.scalar-app .markdown a:hover {
  text-decoration-color: currentColor;
}
.scalar-app .markdown a:has(> code) {
  color: var(--scalar-color-1);
  text-decoration-color: currentColor;
  text-decoration-thickness: 1.5px;
}
.scalar-app .markdown a:has(> code):hover {
  color: var(--scalar-color-accent);
}
.scalar-app .markdown strong {
  font-weight: 650;
  color: var(--scalar-color-1);
}
.scalar-app .property-name {
  font-family: var(--scalar-font-code);
  font-weight: 600;
}
.scalar-app .property-enum-chip {
  background: transparent;
  border: 1px dashed var(--scalar-border-color);
}
.scalar-app .section-column:empty {
  display: none;
}
.scalar-app .tag-section-container > section[id$="-models"] {
  padding-block: 24px;
}
.scalar-app .tag-section-container > section[id$="-models"] .section-header {
  margin-bottom: 0;
}
.scalar-app .tag-section-collapsed:has(> section[id$="-models"]) {
  display: flex;
  align-items: center;
}
.scalar-app .tag-section-collapsed > section[id$="-models"] {
  flex: 1;
}
.scalar-app .tag-section-container > section[id$="-models"] + .show-more {
  top: auto;
  margin: 0 24px 0 0;
}
.scalar-app .endpoints-card .endpoint-path {
  white-space: normal;
  overflow-wrap: anywhere;
}
@container references-container (width > 900px) {
  .scalar-app .tag-section-collapsed:has(> section[id$="-models"]) {
    padding-inline: max(60px, (100% - var(--refs-content-max-width)) / 2);
  }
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
