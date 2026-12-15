import { type MessageDescriptor, type Messages, setupI18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { describe, expect, test } from 'vitest';
import catalog from '../locales/fr/messages.json';

const french = setupI18n({
  locale: 'fr',
  messages: { fr: catalog.messages as unknown as Messages },
});
const previewTabs = "Onglets d'aperçu";

function formatConfirmation({ id, values }: MessageDescriptor): string {
  return french._(id, values);
}

describe('French settings confirmations', () => {
  test.for([
    { label: 'Langue', choice: 'français', expected: 'Langue : français' },
    {
      label: 'Liens internes cassés',
      choice: 'Ne pas afficher',
      expected: 'Liens internes cassés : Ne pas afficher',
    },
  ])('uses correct agreement when setting $label', ({ label, choice, expected }) => {
    const confirmation = formatConfirmation(msg`${{ label }} set to ${{ choice }}`);

    expect(confirmation).toBe(expected);
  });

  test('uses correct agreement when enabling preview tabs', () => {
    const confirmation = formatConfirmation(msg`${{ label: previewTabs }} turned on`);

    expect(confirmation).toBe("Option activée : Onglets d'aperçu");
  });

  test('uses correct agreement when disabling preview tabs', () => {
    const confirmation = formatConfirmation(msg`${{ label: previewTabs }} turned off`);

    expect(confirmation).toBe("Option désactivée : Onglets d'aperçu");
  });

  test.for([
    { setting: 'Langue', expected: 'Paramètre enregistré : Langue' },
    { setting: previewTabs, expected: "Paramètre enregistré : Onglets d'aperçu" },
  ])('uses correct agreement when resetting $setting', ({ setting, expected }) => {
    const confirmation = formatConfirmation(msg`${{ setting }} saved`);

    expect(confirmation).toBe(expected);
  });
});
