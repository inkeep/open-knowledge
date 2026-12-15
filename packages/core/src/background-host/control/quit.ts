import { z } from 'zod';

export const QUIT_REQUEST = 'quit';

export const ICON_QUIT_ARGUMENT = '--quit-from-icon';

export const ICON_QUIT_STAYED_SUFFIX = '.quit-from-icon.stayed';

export const QUIT_SOURCES = ['menu', 'tray'] as const;

export type QuitSource = (typeof QUIT_SOURCES)[number];

export const QuitRequestSchema = z.strictObject({
  by: z.enum(QUIT_SOURCES).meta({
    description:
      'The icon program whose Quit was chosen: `menu` for the Mac menu bar, `tray` for the Windows and Linux tray.',
  }),
});

export type QuitRequest = z.infer<typeof QuitRequestSchema>;

export const QuitReplySchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('quitting').meta({
      description:
        'The app’s windows agreed and the process is stopping for the Quit, either because folder sync agreed or because a stop already under way took the Quit. The app quits on the `stopping` menu event whose reason is `quit`; the asking program quits now.',
    }),
  }),
  z.object({
    outcome: z.literal('stayed').meta({
      description:
        'The app did not agree to the Quit, so the Quit stopped nothing and folder sync was not asked; a stop already under way goes on for its own reason. The asking program keeps running and shows nothing.',
    }),
  }),
  z.object({
    outcome: z.literal('postponed').meta({
      description:
        'Folder sync still has an edit it cannot save, so nothing stopped and folder sync carries on. The asking program keeps running and tells the person why.',
    }),
  }),
]);

export type QuitReply = z.infer<typeof QuitReplySchema>;

export const QUIT_WINDOWS_ASK = 'quit-windows';

export const QUIT_WINDOWS_ANSWERS = ['agreed', 'stayed'] as const;

export type QuitWindowsAnswer = (typeof QUIT_WINDOWS_ANSWERS)[number];

export const QuitWindowsReplySchema = z.object({
  answer: z.enum(QUIT_WINDOWS_ANSWERS).meta({
    description:
      'The app’s answer for all its windows, given without closing any: `agreed` once every window that held unfinished work answered Leave anyway (or none held any), `stayed` once one answered Stay. The app quits only when the process then announces that it is stopping for the Quit.',
  }),
});

export type QuitWindowsReply = z.infer<typeof QuitWindowsReplySchema>;
