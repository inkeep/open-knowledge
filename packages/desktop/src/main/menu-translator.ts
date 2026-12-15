export type MenuTranslatorValues = Readonly<Record<string, string | number>>;

export type MenuTranslator = (
  message: string,
  values?: MenuTranslatorValues,
  context?: string,
) => string;

export function translateEnglish(message: string, values?: MenuTranslatorValues): string {
  if (values === undefined) return message;
  return message.replace(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole));
}
