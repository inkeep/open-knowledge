import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from './combobox';

const GROUPS = [
  { value: 'Admins', items: ['Priya Shah'] },
  { value: 'Members', items: ['Jordan Lee', 'Sam Rivera', 'Morgan Diaz'] },
];

const meta = {
  title: 'Base UI/Combobox',
  component: Combobox,
  args: { items: GROUPS, onValueChange: fn() },
  render: (args) => (
    <div className="w-56">
      <Combobox {...args}>
        <ComboboxTrigger aria-label="New Owner">
          <ComboboxValue placeholder="Pick a new Owner" />
        </ComboboxTrigger>
        <ComboboxContent aria-label="New Owner" className="flex w-72 flex-col">
          <ComboboxPrimitive.Input
            aria-label="Search people"
            placeholder="Search people"
            className="h-9 border-b bg-transparent px-3 text-sm outline-none"
          />
          <ComboboxEmpty>No one matches</ComboboxEmpty>
          <ComboboxList>
            {(group: (typeof GROUPS)[number]) => (
              <ComboboxGroup key={group.value} items={group.items}>
                <ComboboxGroupLabel>{group.value}</ComboboxGroupLabel>
                <ComboboxPrimitive.Collection>
                  {(person: string) => (
                    <ComboboxItem key={person} value={person}>
                      {person}
                    </ComboboxItem>
                  )}
                </ComboboxPrimitive.Collection>
              </ComboboxGroup>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  ),
} satisfies Meta<typeof Combobox>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SearchInPopup: Story = {};

export const Open: Story = { args: { defaultOpen: true }, tags: ['!autodocs'] };
