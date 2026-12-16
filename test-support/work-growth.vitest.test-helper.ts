import type { Session } from 'node:inspector/promises';
import { expect } from 'vitest';

interface WorkSample<T> {
  work: number;
  result: T;
  ran: string[];
}

let recording: Promise<Session> | undefined;

async function startRecording(InspectorSession: typeof Session): Promise<Session> {
  const session = new InspectorSession();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  return session;
}

export async function startWorkProfiler(
  InspectorSession: typeof Session,
  isMeasured: (url: string) => boolean,
): Promise<<T>(read: () => T | Promise<T>) => Promise<WorkSample<Awaited<T>>>> {
  recording ??= startRecording(InspectorSession);
  const session = await recording;
  return async (read) => {
    await session.post('Profiler.takePreciseCoverage');
    const result = await read();
    const { result: coverage } = await session.post('Profiler.takePreciseCoverage');
    const functions = coverage
      .filter(({ url }) => isMeasured(url))
      .flatMap((module) => module.functions);
    const ran = functions.filter(({ ranges }) => ranges.some(({ count }) => count > 0));
    expect(
      ran.filter(({ isBlockCoverage }) => !isBlockCoverage).map(({ functionName }) => functionName),
    ).toEqual([]);
    const work = functions.reduce(
      (total, { ranges }) => total + ranges.reduce((sum, range) => sum + range.count, 0),
      0,
    );
    expect(work).toBeGreaterThan(0);
    return { work, result, ran: ran.map(({ functionName }) => functionName) };
  };
}
