import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { type ReactElement, useEffect } from 'react';

export function renderWithQueryClient(ui: ReactElement, client = new QueryClient()) {
  return render(ui, {
    wrapper: function QueryClientWrapper({ children }) {
      useEffect(() => () => client.clear(), []);
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    },
  });
}
