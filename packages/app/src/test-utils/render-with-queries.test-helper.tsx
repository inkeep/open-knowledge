import { QueryClientProvider } from '@tanstack/react-query';
import { type RenderOptions, render as renderUnwrapped } from '@testing-library/react';
import type { JSXElementConstructor, ReactElement, ReactNode } from 'react';
import { createQueryClient } from '@/lib/data/query-client';

type Wrapper = JSXElementConstructor<{ children: ReactNode }> | undefined;

function withQueries(Inner: Wrapper) {
  const client = createQueryClient();
  return function QueriesWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        {Inner === undefined ? children : <Inner>{children}</Inner>}
      </QueryClientProvider>
    );
  };
}

export function render(ui: ReactElement, options: RenderOptions = {}) {
  return renderUnwrapped(ui, { ...options, wrapper: withQueries(options.wrapper) });
}
