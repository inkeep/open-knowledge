import type { LanguagePreference } from '@inkeep/openknowledge-core/i18n/locales';
import { trace } from '@opentelemetry/api';
import { narrowLanguagePreference } from './use-apply-config-language';

const TRACER_NAME = 'openknowledge-app';

export function recordLanguagePreferenceChanged({
  from,
  to,
}: {
  from: LanguagePreference;
  to: LanguagePreference;
}): void {
  try {
    trace
      .getTracer(TRACER_NAME)
      .startSpan('ok.language.preferenceChanged', {
        attributes: { 'ok.language.from': from, 'ok.language.to': to },
      })
      .end();
  } catch (err) {
    console.warn(
      '[language-telemetry] span emit failed:',
      err instanceof Error ? err : String(err),
    );
  }
}

export function recordLanguagePick({
  from,
  to,
}: {
  readonly from: unknown;
  readonly to: unknown;
}): void {
  const previous = narrowLanguagePreference(from) ?? 'system';
  const next = narrowLanguagePreference(to) ?? 'system';
  if (previous !== next) recordLanguagePreferenceChanged({ from: previous, to: next });
}
