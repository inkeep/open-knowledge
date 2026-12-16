import type { Session } from 'node:inspector/promises';
import { expect } from 'vitest';

interface WorkSample<T> {
  work: number;
  result: T;
  ran: string[];
}

let recording: Promise<Session> | undefined;

const observedClockSteps = 3;
const clockStepsPerSample = 20;

function threadCpuMicros(): number {
  const { user, system } = process.threadCpuUsage();
  return user + system;
}

function threadClockStepMicros(): number {
  let previous = threadCpuMicros();
  let largestStep = 0;
  for (let steps = 0; steps < observedClockSteps; ) {
    const now = threadCpuMicros();
    if (now !== previous) {
      largestStep = Math.max(largestStep, now - previous);
      previous = now;
      steps++;
    }
  }
  return largestStep;
}

function cpuMicrosOver(read: () => unknown, reads: number): number {
  const start = process.threadCpuUsage();
  for (let i = 0; i < reads; i++) read();
  const { user, system } = process.threadCpuUsage(start);
  return user + system;
}

function medianCpuMicros(read: () => unknown): number {
  read();
  const shortestSample = threadClockStepMicros() * clockStepsPerSample;
  for (let reads = 1; ; reads *= 2) {
    const samples = Array.from({ length: 5 }, () => cpuMicrosOver(read, reads)).sort(
      (a, b) => a - b,
    );
    if (samples[2] >= shortestSample) return samples[2] / reads;
  }
}

export function cpuTimeGrowth(
  readSmall: () => unknown,
  readLarge: () => unknown,
  readsPerSmallSample: number,
): number {
  const smallWork =
    medianCpuMicros(() => {
      for (let i = 0; i < readsPerSmallSample; i++) readSmall();
    }) / readsPerSmallSample;
  return medianCpuMicros(readLarge) / smallWork;
}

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
