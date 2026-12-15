export class AdmissionCheck {
  readonly #check: () => void;
  #failure: { readonly error: unknown } | null = null;

  constructor(check: () => void) {
    this.#check = check;
  }

  get failed(): boolean {
    return this.#failure !== null;
  }

  readonly assert = (): void => this.run(this.#check);

  run<T>(check: () => T): T {
    try {
      return check();
    } catch (error) {
      this.#failure = { error };
      throw error;
    }
  }

  async preserve<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.throwIfFailed();
    }
  }

  throwIfFailed(): void {
    if (this.#failure !== null) throw this.#failure.error;
  }
}
