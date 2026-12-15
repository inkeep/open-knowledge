import type { Meta, StoryObj } from '@storybook/react-vite';
import { FileText, X } from 'lucide-react';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from './base-attachment';

const STATES = ['idle', 'uploading', 'processing', 'error', 'done'] as const;

const meta = {
  title: 'Base UI/Attachment',
  component: Attachment,
  args: { state: 'done', size: 'default', orientation: 'horizontal' },
  argTypes: {
    state: { control: 'select', options: STATES },
    size: { control: 'select', options: ['default', 'sm', 'xs'] },
    orientation: { control: 'select', options: ['horizontal', 'vertical'] },
  },
} satisfies Meta<typeof Attachment>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  render: (args) => (
    <Attachment {...args}>
      <AttachmentMedia>
        <FileText aria-hidden="true" />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>quarterly-notes.md</AttachmentTitle>
        <AttachmentDescription>12 KB</AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction aria-label="Remove quarterly-notes.md">
          <X className="size-3.5" />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  ),
};

export const States: Story = {
  render: (args) => (
    <AttachmentGroup className="max-w-xl">
      {STATES.map((state) => (
        <Attachment key={state} {...args} size="xs" state={state}>
          <AttachmentMedia>
            <FileText aria-hidden="true" />
          </AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle>{state}.md</AttachmentTitle>
            <AttachmentDescription>{state}</AttachmentDescription>
          </AttachmentContent>
          <AttachmentActions>
            <AttachmentAction aria-label={`Remove ${state}.md`}>
              <X className="size-3.5" />
            </AttachmentAction>
          </AttachmentActions>
        </Attachment>
      ))}
    </AttachmentGroup>
  ),
};

export const WithTrigger: Story = {
  args: { orientation: 'vertical' },
  render: (args) => (
    <Attachment {...args} className="w-40">
      <AttachmentMedia>
        <FileText aria-hidden="true" />
      </AttachmentMedia>
      <AttachmentTrigger aria-label="Open quarterly-notes.md" />
      <AttachmentContent>
        <AttachmentTitle>quarterly-notes.md</AttachmentTitle>
        <AttachmentDescription>12 KB</AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction variant="secondary" aria-label="Remove quarterly-notes.md">
          <X className="size-3.5" />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  ),
};
