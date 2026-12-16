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
