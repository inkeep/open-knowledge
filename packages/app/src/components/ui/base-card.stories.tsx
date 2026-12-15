import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from './base-button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from './base-card';

const meta = {
  title: 'Base UI/Card',
  component: Card,
  args: { size: 'default' },
  argTypes: { size: { control: 'inline-radio', options: ['default', 'sm'] } },
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  render: (args) => (
    <Card {...args} className="w-80">
      <CardHeader>
        <CardTitle>Invite your team</CardTitle>
        <CardDescription>Members can read and edit every page in this brain.</CardDescription>
        <CardAction>
          <Button variant="ghost" size="sm">
            Skip
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>Send invitations by email or share a link.</CardContent>
      <CardFooter className="justify-end">
        <Button size="sm">Invite</Button>
      </CardFooter>
    </Card>
  ),
};

export const AsLandmark: Story = {
  args: { size: 'sm' },
  render: (args) => (
    <Card {...args} render={<section aria-label="Stay in the loop" />} className="w-72">
      <CardContent>Product updates in your inbox.</CardContent>
    </Card>
  ),
};
