import { expect } from 'vitest';
import type { StartAtLoginArgumentAnswer } from './start-at-login.ts';

export function checkWindowsLoginChanges(
  executable: string,
  answer: (value: string) => StartAtLoginArgumentAnswer,
  readCommand: () => string | null,
): void {
  const registered = { exitCode: 0, line: JSON.stringify({ system: 'registered' }) };
  const notRegistered = { exitCode: 0, line: JSON.stringify({ system: 'not_registered' }) };
  expect(readCommand()).toBeNull();
  expect(answer('status')).toEqual(notRegistered);

  for (const mode of ['background', 'app', 'background'] as const) {
    expect.soft(answer(mode)).toEqual(registered);
    expect(readCommand()).toBe(
      mode === 'background' ? `"${executable}" --background` : `"${executable}"`,
    );
    expect.soft(answer('status')).toEqual({
      exitCode: 0,
      line: JSON.stringify({ system: 'registered', starts: mode }),
    });
  }

  expect(answer('off')).toEqual(notRegistered);
  expect(readCommand()).toBeNull();
  expect(answer('status')).toEqual(notRegistered);
}
