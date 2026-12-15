import * as z from 'zod';

const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

const EMAIL_DOMAIN_EXAMPLES = ['acme.com', 'eng.acme.co.uk'] as const;

export const STANDARD_STRING_FORMATS: ReadonlySet<string> = new Set([
  'date-time',
  'date',
  'time',
  'duration',
  'email',
  'idn-email',
  'hostname',
  'idn-hostname',
  'ipv4',
  'ipv6',
  'uri',
  'uri-reference',
  'uuid',
]);

export function isHostname(value: string): boolean {
  return value.length >= 3 && value.length <= 253 && HOSTNAME_PATTERN.test(value);
}

export function isEmailDomain(value: string): boolean {
  return isHostname(value);
}

export function isEmailAddress(value: string): boolean {
  return EMAIL_PATTERN.test(value);
}

export function emailDomainSchema(description: string) {
  return z
    .stringFormat(
      'hostname',
      (value) => {
        const length = [...value].length;
        return length < 3 || length > 253 || isEmailDomain(value);
      },
      'Invalid domain name: expected a lowercase email domain such as acme.com',
    )
    .min(3)
    .max(253)
    .meta({
      description,
      examples: [...EMAIL_DOMAIN_EXAMPLES],
    });
}

export const EmailDomainSchema = emailDomainSchema(
  'A valid lowercase email domain, such as `acme.com`.',
).meta({ id: 'EmailDomain' });

export function hostnameSchema(description: string, examples: readonly string[]) {
  return z
    .stringFormat(
      'hostname',
      isHostname,
      'Invalid hostname: expected a lowercase domain such as docs.openknowledge.page',
    )
    .meta({
      description,
      examples: [...examples],
    });
}

export function emailSchema(description: string) {
  return z
    .stringFormat(
      'email',
      isEmailAddress,
      'Invalid email address: expected an address such as jordan@acme.com',
    )
    .meta({
      description,
      examples: ['jordan@acme.com'],
    });
}

export function nullableEmailSchema(description: string) {
  return z
    .stringFormat(
      'email',
      isEmailAddress,
      'Invalid email address: expected an address such as jordan@acme.com',
    )
    .nullable()
    .meta({
      description,
      examples: ['jordan@acme.com'],
    });
}
