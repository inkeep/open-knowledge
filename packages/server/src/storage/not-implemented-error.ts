export class NotImplementedError extends Error {
  readonly provider: string;
  readonly method: string;

  constructor(provider: string, method: string) {
    super(`${provider}.${method} is not implemented by this storage provider`);
    this.name = 'NotImplementedError';
    this.provider = provider;
    this.method = method;
  }
}

export function notImplemented(provider: string, method: string): never {
  throw new NotImplementedError(provider, method);
}
