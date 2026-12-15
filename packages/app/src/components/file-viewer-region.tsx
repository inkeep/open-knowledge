import { type ComponentProps, createContext, use } from 'react';

export const FILE_VIEWER_REGION_SELECTOR = '[data-file-viewer-region]';

const InsideFileViewerRegion = createContext(false);

export function FileViewerRegion({
  name,
  children,
  ...section
}: ComponentProps<'section'> & { readonly name: string }) {
  const named = !use(InsideFileViewerRegion);
  return (
    <section
      {...section}
      {...(named ? { 'aria-label': name, tabIndex: -1, 'data-file-viewer-region': '' } : {})}
    >
      <InsideFileViewerRegion value>{children}</InsideFileViewerRegion>
    </section>
  );
}
