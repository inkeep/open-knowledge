import { TextLink } from '@/components/ui/text-link';

export function MailLink({ address }: { readonly address: string }) {
  return (
    <TextLink href={`mailto:${address}`} translate="no">
      {address}
    </TextLink>
  );
}
