interface EarlyHandshake {
  fail(error: unknown): void;
}

let earlyHandshake: EarlyHandshake | undefined;

export function markEarlyHandshake(session: EarlyHandshake): () => void {
  earlyHandshake = session;
  return () => {
    if (earlyHandshake === session) earlyHandshake = undefined;
  };
}

export function earlyHandshakeAnswers(): boolean {
  return earlyHandshake !== undefined;
}

export function failEarlyHandshake(error: unknown): void {
  earlyHandshake?.fail(error);
}

export class WorkingDirectoryError extends Error {
  override readonly name = 'WorkingDirectoryError';

  constructor(directory: string, cause: unknown) {
    const code =
      cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
        ? cause.code
        : 'unknown error';
    super(`cannot chdir to --cwd ${directory}: ${code}`, { cause });
  }
}
