import { z } from 'zod';

export const CUSTOM_COMPONENT_MANIFEST_VERSION = 1;

const propBase = {
  name: z.string().min(1),
  required: z.boolean(),
  description: z.string().optional(),
  hidden: z.boolean().optional(),
  advanced: z.boolean().optional(),
  omitOnDefault: z.boolean().optional(),
  legacyNames: z.array(z.string()).readonly().optional(),
};

const WIKI_EMBED_PICKERS = ['image', 'video', 'audio', 'file'] as const;

const PROP_LANGUAGES = [
  'mermaid',
  'latex',
  'html',
  'json',
  'yaml',
  'javascript',
  'markdown',
] as const;

export const SerializablePropDefSchema = z.discriminatedUnion('type', [
  z.object({
    ...propBase,
    type: z.literal('string'),
    defaultValue: z.string().optional(),
    accept: z.array(z.string()).readonly().optional(),
    autoFocus: z.boolean().optional(),
    language: z.enum(PROP_LANGUAGES).optional(),
    iconPicker: z.boolean().optional(),
    colorPicker: z.boolean().optional(),
    cssLengthInput: z.boolean().optional(),
    documentPicker: z.boolean().optional(),
    boardPicker: z.boolean().optional(),
    mirrorSourcePicker: z.string().optional(),
    wikiEmbedPicker: z.enum(WIKI_EMBED_PICKERS).optional(),
    shownAsText: z.boolean().optional(),
  }),
  z.object({
    ...propBase,
    type: z.literal('boolean'),
    defaultValue: z.boolean().optional(),
  }),
  z.object({
    ...propBase,
    type: z.literal('number'),
    defaultValue: z.number().optional(),
  }),
  z
    .object({
      ...propBase,
      type: z.literal('enum'),
      enumValues: z.tuple([z.string()]).rest(z.string()),
      defaultValue: z.string().optional(),
      unsetChoice: z.boolean().optional(),
      unsetChoiceLabel: z.enum(['none', 'default']).optional(),
    })
    .superRefine(({ enumValues, defaultValue }, context) => {
      if (defaultValue === undefined || enumValues.includes(defaultValue)) return;
      context.addIssue({
        code: 'custom',
        path: ['defaultValue'],
        message: `Invalid option: expected one of ${enumValues.map((value) => JSON.stringify(value)).join('|')}`,
      });
    }),
  z.object({ ...propBase, type: z.literal('reactnode') }),
]);

export const CustomComponentDiagnosticSchema = z.object({
  code: z.string(),
  message: z.string(),
  filePath: z.string(),
  line: z.number(),
  severity: z.enum(['warning', 'error']),
});

const ComponentEditorFields = {
  icon: z.string().optional(),
  placeholder: z
    .strictObject({ label: z.string().optional(), icon: z.string().optional() })
    .optional(),
};

export const CustomComponentManifestEntrySchema = z.object({
  name: z.string().min(1),
  displayName: z.string(),
  description: z.string().optional(),
  searchTerms: z.array(z.string()).optional(),
  legacyNames: z.array(z.string()).readonly().optional(),
  category: z.enum(['content', 'media', 'embed']).optional(),
  ...ComponentEditorFields,
  hasChildren: z.boolean(),
  props: z.array(SerializablePropDefSchema),
  emptyChildName: z.string().optional(),
  exampleBody: z.string().optional(),
  example: z.string().optional(),
});

export const CustomComponentPropOverrideSchema = z.strictObject({
  defaultValue: z.json().optional(),
  hidden: z.boolean().optional(),
  omitOnDefault: z.boolean().optional(),
});

const PROP_VALUE_MATCHERS = ['not-true', 'youtube-url', 'vimeo-url', 'loom-url'] as const;

export const PropHideRuleSchema = z.strictObject({
  prop: z.string().min(1),
  matches: z.array(z.enum(PROP_VALUE_MATCHERS)).min(1),
});

export const DefaultComponentPropOverrideSchema = CustomComponentPropOverrideSchema.extend({
  advanced: z.boolean().optional(),
  accept: z.array(z.string()).readonly().optional(),
  autoFocus: z.boolean().optional(),
  language: z.enum(PROP_LANGUAGES).optional(),
  iconPicker: z.boolean().optional(),
  colorPicker: z.boolean().optional(),
  cssLengthInput: z.boolean().optional(),
  documentPicker: z.boolean().optional(),
  boardPicker: z.boolean().optional(),
  mirrorSourcePicker: z.string().optional(),
  wikiEmbedPicker: z.enum(WIKI_EMBED_PICKERS).optional(),
  shownAsText: z.boolean().optional(),
  unsetChoice: z.boolean().optional(),
  unsetChoiceLabel: z.enum(['none', 'default']).optional(),
  legacyNames: z.array(z.string()).readonly().optional(),
  hideWhen: PropHideRuleSchema.optional(),
}).strict();

export const DefaultComponentOverrideSchema = CustomComponentManifestEntrySchema.pick({
  displayName: true,
  searchTerms: true,
  legacyNames: true,
  category: true,
  emptyChildName: true,
})
  .partial()
  .extend({
    ...ComponentEditorFields,
    props: z.record(z.string(), DefaultComponentPropOverrideSchema).optional(),
  })
  .strict();

export const CustomComponentManifestSchema = z.object({
  version: z.literal(CUSTOM_COMPONENT_MANIFEST_VERSION),
  components: z.array(CustomComponentManifestEntrySchema),
});
