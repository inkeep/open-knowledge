import { act, cleanup, screen } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pushRoute, subscribeRoute } from '@/lib/app-route';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/upload-request/UploadRequestDialog', () => ({
  UploadRequestDialog: () => <div role="dialog" aria-label="File request" />,
}));

const { UploadRequestTrigger } = await import('./App');

const shown = `${location.pathname}${location.search}`;

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', shown);
});

function Editor({ mode }: { mode: 'visible' | 'hidden' }) {
  return (
    <Activity mode={mode}>
      <UploadRequestTrigger />
    </Activity>
  );
}

test('a file request that arrives while the editor is hidden opens its dialog when the editor shows again', async () => {
  const view = renderWithI18n(<Editor mode="visible" />);
  await act(async () => view.rerender(<Editor mode="hidden" />));
  const heard = Promise.withResolvers<void>();
  const stopHearing = subscribeRoute(() => heard.resolve());

  pushRoute('#upload-request=0f8fad5b-d9cb-469f-a165-70867728950e');
  await heard.promise;
  stopHearing();
  await act(async () => view.rerender(<Editor mode="visible" />));

  expect(await screen.findByRole('dialog', { name: 'File request' })).toBeTruthy();
});
