import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { expect, test } from 'vitest';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { configureTagSuggestion } from './tag-suggestion';

test('destroying the editor cancels its pending tag request', async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const answer = Promise.withResolvers<Response>();
  routePublicApiRequests(window, async (_scope, _url, init) => {
    const signal = init.signal;
    if (!signal) throw new Error('The tag request must carry a cancellation signal');
    started.resolve(signal);
    const aborted = Promise.withResolvers<never>();
    signal.addEventListener('abort', () => aborted.reject(signal.reason), {
      once: true,
    });
    return Promise.race([answer.promise, aborted.promise]);
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({ element: host, extensions: [StarterKit] });
  editor.registerPlugin(configureTagSuggestion(editor));
  try {
    editor.commands.insertContent('#pending');
    const signal = await started.promise;
    await act(async () => editor.destroy());
    expect(signal.aborted).toBe(true);
  } finally {
    await act(async () => {
      answer.resolve(Response.json({ items: [] }));
      if (!editor.isDestroyed) editor.destroy();
    });
    host.remove();
  }
});
