import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { TextLink, TextLinkButton } from './text-link';

const meta = {
  title: 'Base UI/TextLink',
  component: TextLink,
  args: {
    children: 'How account deletion works',
    href: 'https://openknowledge.ai/docs/features/account-deletion',
    external: false,
    newTab: false,
  },
} satisfies Meta<typeof TextLink>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Contexts: Story = {
  render: () => (
    <div className="flex max-w-lg flex-col gap-4 text-sm">
      <p className="text-muted-foreground">
        Only want to leave a workspace?{' '}
        <TextLinkButton onClick={fn()}>Go to Workspaces</TextLinkButton>.{' '}
        <TextLink href="https://openknowledge.ai/docs/features/account-deletion" external>
          How account deletion works
        </TextLink>
      </p>
      <p className="text-foreground">
        To change this setting, contact{' '}
        <TextLink href="mailto:support@openknowledge.com" translate="no">
          support@openknowledge.com
        </TextLink>{' '}
        or open{' '}
        <TextLink href="#shared-file" newTab>
          Pricing notes
        </TextLink>
        .
      </p>
      <p className="text-muted-foreground">
        Pending action:{' '}
        <TextLinkButton disabled focusableWhenDisabled onClick={fn()}>
          Resend code
        </TextLinkButton>
      </p>
    </div>
  ),
};
