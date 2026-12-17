import { randomUUID } from 'node:crypto';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { defineScenario } from '../lib/scenario.ts';

export default defineScenario({
  name: 'server-bridge-spans-canary',
  description:
    'Drive a representative agent-write cycle and confirm bridge spans appear in OTLP output (when SDK enabled)',
  async run(ctx) {
    await ctx.page.goto(ctx.opts.target, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await ctx.page.waitForTimeout(500);

    const probe = {
      documentPath: `perf-canary-${randomUUID()}`,
      headers: {
        [SESSION_ID_HEADER]: 'perf-canary',
        [SESSION_NAME_HEADER]: 'Perf canary',
      },
    };
    const { ok, error, cleanupStatus } = await ctx.page.evaluate(
      async ({ documentPath, headers }) => {
        const written = await (async () => {
          try {
            const created = await fetch('/v1/brains/local/documents', {
              method: 'POST',
              headers: {
                'openknowledge-connection-type': 'browser',
                'Content-Type': 'application/json',
                ...headers,
              },
              body: JSON.stringify({ path: `${documentPath}.md`, content: '' }),
            });
            if (created.status !== 201) {
              return { ok: false, error: `create answered HTTP ${created.status}` };
            }
            const { document }: { document: { id: string } } = await created.json();
            const res = await fetch(
              `/v1/brains/local/documents/${encodeURIComponent(document.id)}/content/write`,
              {
                method: 'POST',
                headers: {
                  'openknowledge-connection-type': 'browser',
                  'Content-Type': 'application/json',
                  ...headers,
                },
                body: JSON.stringify({ mode: 'replace', content: '# Canary write\n\nbody\n' }),
              },
            );
            if (!res.ok) {
              return { ok: false, error: `HTTP ${res.status}` };
            }
            const answer: { outcome?: unknown } = await res.json();
            if (answer.outcome === 'refused') {
              return { ok: false, error: `HTTP ${res.status} with outcome refused` };
            }
            return { ok: true, error: null };
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        })();
        const cleanupStatus = await (async () => {
          const lookup = await fetch(
            `/v1/brains/local/documents/lookup?${new URLSearchParams({ path: `${documentPath}.md` })}`,
            { headers: { 'openknowledge-connection-type': 'browser', ...headers } },
          );
          if (!lookup.ok) return lookup.status;
          const { id }: { id: string } = await lookup.json();
          const removed = await fetch(
            `/v1/brains/local/documents/${encodeURIComponent(id)}?permanent=true`,
            {
              method: 'DELETE',
              headers: { 'openknowledge-connection-type': 'browser', ...headers },
            },
          );
          return removed.status;
        })().then(
          (status) => String(status),
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        );
        return { ...written, cleanupStatus };
      },
      probe,
    );

    if (cleanupStatus !== '200' && (ok || cleanupStatus !== '404')) {
      ctx.note(
        `deleting the probe page ${probe.documentPath}.md answered ${cleanupStatus}; remove it from the content directory by hand`,
      );
    }

    if (!ok) {
      ctx.note(`agent-write probe failed: ${error}; spans cannot be asserted`);
      ctx.recordMetric('server-bridge-spans.probeOk', false);
      return;
    }

    ctx.recordMetric('server-bridge-spans.probeOk', true);
    ctx.note(
      'Span emission is asserted at server-tier in observer-bridge-spans.test.ts; this scenario only confirms the bridge cycle ran end-to-end.',
    );
  },
});
