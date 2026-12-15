import * as z from 'zod';

export const STILL_MOVING_ITEMS_LISTED = 3;

export const StillMovingRefusalSchema = z
  .object({
    folder: z
      .string()
      .meta({ description: 'Path of the folder that couldn’t be deleted, relative to the brain.' }),
    items: z
      .array(
        z.object({
          path: z.string().meta({
            description: 'Item path relative to `folder`. Folder paths end with `/`.',
          }),
          movingTo: z.string().meta({
            description:
              'Destination folder relative to the brain. An empty string means the root.',
          }),
        }),
      )
      .meta({
        description: `Up to ${STILL_MOVING_ITEMS_LISTED} items still moving, sorted by path.`,
      }),
    total: z.number().int().positive().meta({
      description: 'Total number of items still moving, including those omitted from `items`.',
    }),
  })
  .meta({
    id: 'StillMovingRefusal',
    description: 'The items in a folder that are still moving to another folder.',
  });

export type StillMovingRefusal = z.infer<typeof StillMovingRefusalSchema>;
