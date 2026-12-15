import { expect, test, vi } from 'vitest';
import { scheduleInlineMermaid } from './inline-mermaid-admission';

test('removing a stalled chart admits the newly visible chart after scrolling', async ({
  onTestFinished,
}) => {
  const scroller = document.createElement('div');
  scroller.style.cssText = 'height: 120px; overflow: auto;';
  const charts = ['Removed', 'Previous', 'Current'].map((label) => {
    const chart = document.createElement('div');
    chart.textContent = label;
    chart.style.height = '60px';
    scroller.append(chart);
    return chart;
  });
  const [removed, previous, current] = charts;
  if (!removed || !previous || !current) throw new Error('Missing chart');
  current.style.marginTop = '300px';
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  const started: Element[] = [];
  const first = Promise.withResolvers<void>();
  const cancel = charts.map((chart) =>
    scheduleInlineMermaid(chart, () => {
      started.push(chart);
      first.resolve();
    }),
  );
  onTestFinished(() => {
    for (const release of cancel) release();
  });
  await first.promise;
  expect(started).toEqual([removed]);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  scroller.scrollTop = scroller.scrollHeight;
  expect(previous.getBoundingClientRect().bottom).toBeLessThan(
    scroller.getBoundingClientRect().top,
  );
  expect(current.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    scroller.getBoundingClientRect().bottom,
  );
  removed.remove();
  cancel[0]?.();
  vi.runOnlyPendingTimers();
  expect(started).toEqual([removed, current]);
});
