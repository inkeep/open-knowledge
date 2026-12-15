import { afterEach, beforeEach, vi } from 'vitest';

export interface PidSignal {
  readonly pid: number;
  readonly signal: string | number | undefined;
}

export function recordPidSignals(): () => PidSignal[] {
  const probeProcess = process.kill.bind(process);
  const sent: PidSignal[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) return probeProcess(pid, 0);
      sent.push({ pid, signal });
      return true;
    });
  });
  afterEach(() => {
    vi.mocked(process.kill).mockRestore();
  });
  return () => [...sent];
}
