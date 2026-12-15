export function withCharacterReadLimit(inputLength: number, run: () => void): number {
  const original = String.prototype.charCodeAt;
  let reads = 0;
  String.prototype.charCodeAt = function (this: string, index: number): number {
    if (this.length === inputLength && ++reads > inputLength)
      throw new Error('Admission scan exceeded one character read per input code unit');
    return original.call(this, index);
  };
  try {
    run();
    return reads;
  } finally {
    String.prototype.charCodeAt = original;
  }
}

export function withTagSearchLimit(inputLength: number, run: () => void): number {
  const original = String.prototype.indexOf;
  let units = 0;
  String.prototype.indexOf = new Proxy(original, {
    apply(target, receiver: unknown, args: Parameters<typeof original>) {
      const result = target.apply(receiver, args);
      if (
        typeof receiver === 'string' &&
        receiver.length === inputLength &&
        (args[0] === '<' || args[0] === '>') &&
        (args[1] === undefined || typeof args[1] === 'number')
      ) {
        const position = Math.trunc(args[1] ?? 0);
        const from = Math.min(inputLength, Math.max(0, Number.isNaN(position) ? 0 : position));
        units += result === -1 ? inputLength - from : result - from + 1;
        if (args[0] === '<' && result !== -1) units += 2;
        if (units > 3 * inputLength)
          throw new Error('Math tag searches exceeded the linear input budget');
      }
      return result;
    },
  });
  try {
    run();
    return units;
  } finally {
    String.prototype.indexOf = original;
  }
}

export function withLineSplitLimit(input: string, run: () => void): number {
  const original = String.prototype.split;
  let units = 0;
  String.prototype.split = new Proxy(original, {
    apply(target, receiver: unknown, args: unknown[]) {
      if (
        typeof receiver === 'string' &&
        args[0] === '\n' &&
        args[1] === undefined &&
        receiver.slice(0, 64).includes('<div>x</div>')
      ) {
        units += receiver.length;
        if (units > 16 * input.length)
          throw new Error('HTML line scans exceeded the linear input budget');
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    input.split('\n');
    run();
    return units;
  } finally {
    String.prototype.split = original;
  }
}
