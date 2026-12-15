type Answer = Record<string, unknown>;

export function withoutRetiredFields(
  retired: readonly string[] | undefined,
): ((answer: Answer) => Answer) | undefined {
  if (retired === undefined || retired.length === 0) return undefined;
  return (answer) => {
    if (!retired.some((field) => Object.hasOwn(answer, field))) return answer;
    return Object.fromEntries(Object.entries(answer).filter(([key]) => !retired.includes(key)));
  };
}
