import { zodResolver } from '@hookform/resolvers/zod';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { useId } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { useKnownSignedInEmail } from '@/cloud-web/shell-data';
import { commitContactEmail, contactEmailStore } from '@/lib/contact-email-store';
import { submitFeedback, toFeedbackAttachmentPayloads } from '@/lib/feedback';
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_IMAGE_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES,
} from '@/lib/image-attachments';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ImageAttachmentTextarea, useImageAttachmentIntake } from './ImageAttachments';
import { Button } from './ui/base-button';
import { Checkbox } from './ui/base-checkbox';
import { Field, FieldError, FieldLabel } from './ui/base-field';
import { CardRadioGroup, CardRadioItem } from './ui/base-radio-group';
import { ToggleGroup, ToggleGroupItem } from './ui/base-toggle-group';
import { Input } from './ui/input';

const REASONS: { value: string; label: MessageDescriptor }[] = [
  { value: 'missing-feature', label: msg`Missing a feature` },
  { value: 'hard-to-use', label: msg`Hard to use` },
  { value: 'too-slow', label: msg`Too slow` },
  { value: 'something-broke', label: msg`Something broke` },
  { value: 'formatting', label: msg`Formatting looked wrong` },
  { value: 'other', label: msg`Other` },
];

const MAX_ATTACHMENTS = MAX_IMAGE_ATTACHMENTS;

const pillClassName =
  'rounded-full border border-input bg-transparent px-3 data-pressed:border-primary data-pressed:bg-primary/5 data-pressed:text-primary';

const ratingClassName =
  'flex-row items-center justify-center gap-2 border-input bg-transparent py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground data-checked:text-primary';

export type FeedbackRating = 'positive' | 'negative';

export const FeedbackForm = ({
  onSuccess,
  successToast = true,
  source = 'resources_menu',
  compact,
}: {
  onSuccess?: (rating: FeedbackRating) => void;
  successToast?: boolean;
  source?: string;
  compact?: boolean;
}) => {
  const { t } = useLingui();
  const emailErrorId = useId();
  const reasonsLabelId = useId();
  const accountEmail = useKnownSignedInEmail({ load: true });

  const schema = z
    .object({
      rating: z.enum(['positive', 'negative'], { error: t`Please choose Good or Not great.` }),
      reasons: z.array(z.string()),
      message: z.string(),
      attachments: z
        .array(z.instanceof(File))
        .max(MAX_ATTACHMENTS, t`You can attach up to ${MAX_ATTACHMENTS} images.`)
        .refine(
          (files) =>
            files.every((f) => (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(f.type)),
          t`Only PNG, JPEG, or WebP images are allowed.`,
        )
        .refine(
          (files) =>
            files.reduce((total, f) => total + f.size, 0) <= MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES,
          t`Attachments must total under 3 MB.`,
        ),
      shareEmail: z.boolean(),
      email: z.string(),
    })
    .refine(
      (data) =>
        accountEmail !== null || !data.shareEmail || z.email().safeParse(data.email).success,
      {
        path: ['email'],
        error: t`Please enter a valid email.`,
      },
    );

  const rememberedEmail = contactEmailStore.getSnapshot().email;

  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: {
      rating: undefined,
      reasons: [],
      message: '',
      attachments: [],
      shareEmail: rememberedEmail !== null,
      email: rememberedEmail ?? '',
    },
  });

  const rating = useWatch({ control: form.control, name: 'rating' });

  const showBeyondRating = !compact || rating != null;
  const shareEmail = useWatch({ control: form.control, name: 'shareEmail' });

  const attachments = useWatch({ control: form.control, name: 'attachments' });
  const attachmentsError = form.formState.errors.attachments;
  const setAttachments = (files: File[]) =>
    form.setValue('attachments', files, { shouldValidate: true });
  const attachmentIntake = useImageAttachmentIntake({
    files: attachments,
    onChange: setAttachments,
    disabled: form.formState.isSubmitting,
  });

  const onSubmit = async (data: z.infer<typeof schema>) => {
    try {
      const email = accountEmail ?? (data.shareEmail && data.email ? data.email : undefined);
      const attachments = await toFeedbackAttachmentPayloads(data.attachments);
      const result = await submitFeedback({
        kind: 'general',
        rating: data.rating,
        reasons: data.reasons,
        message: data.message.trim() || undefined,
        email,
        ...attachments,
        source,
      });
      if (result.ok) {
        if (successToast) toast.show({ title: t`Thanks for the feedback!`, tone: 'success' });
        if (accountEmail === null) commitContactEmail(data.shareEmail, data.email);
        const remembered = contactEmailStore.getSnapshot().email;
        form.reset({
          rating: undefined,
          reasons: [],
          message: '',
          attachments: [],
          shareEmail: remembered !== null,
          email: remembered ?? '',
        });
        onSuccess?.(data.rating);
        return;
      }
      if (result.reason === 'unavailable') {
        toast.show({
          title: t`Feedback isn't available right now. Please try again later.`,
          tone: 'error',
        });
        return;
      }
      toast.show({
        title: t`Something went wrong sending your feedback. Please try again.`,
        tone: 'error',
      });
    } catch (err) {
      console.warn(
        `[feedback] action=submit result=unexpected-error message=${err instanceof Error ? err.message : String(err)}`,
      );
      toast.show({
        title: t`Something went wrong sending your feedback. Please try again.`,
        tone: 'error',
      });
    }
  };

  const ratingSection = (
    <Controller
      control={form.control}
      name="rating"
      render={({ field, fieldState }) => (
        <Field invalid={fieldState.invalid} className="gap-2">
          <CardRadioGroup
            aria-label={t`Rate your experience`}
            value={field.value ?? null}
            onValueChange={(value) => {
              field.onChange(value);
              if (value === 'positive') form.setValue('reasons', []);
            }}
            className="grid-cols-2 gap-2"
          >
            <CardRadioItem value="positive" className={cn(ratingClassName, compact && 'text-1sm')}>
              <ThumbsUp className="size-4" />
              <Trans>Good</Trans>
            </CardRadioItem>
            <CardRadioItem value="negative" className={cn(ratingClassName, compact && 'text-1sm')}>
              <ThumbsDown className="size-4" />
              <Trans>Not great</Trans>
            </CardRadioItem>
          </CardRadioGroup>
          {fieldState.invalid ? <FieldError match>{fieldState.error?.message}</FieldError> : null}
        </Field>
      )}
    />
  );

  return (
    <form
      onSubmit={form.handleSubmit(onSubmit)}
      onPaste={attachmentIntake.onPaste}
      className={compact ? 'flex flex-col gap-5' : 'space-y-5'}
    >
      {compact ? <div className="flex flex-col gap-2">{ratingSection}</div> : ratingSection}
      {showBeyondRating && (
        <>
          <div className={compact ? 'space-y-5' : 'space-y-3'}>
            {rating === 'negative' && (
              <Controller
                control={form.control}
                name="reasons"
                render={({ field }) => (
                  <Field className="gap-2">
                    <FieldLabel id={reasonsLabelId} className="leading-none">
                      <Trans>What got in the way?</Trans>
                    </FieldLabel>
                    <ToggleGroup
                      aria-labelledby={reasonsLabelId}
                      multiple
                      variant="outline"
                      spacing={2}
                      value={field.value}
                      onValueChange={(value) => field.onChange(value)}
                      className="w-full flex-wrap justify-start"
                    >
                      {REASONS.map((reason) => (
                        <ToggleGroupItem
                          key={reason.value}
                          value={reason.value}
                          className={cn(pillClassName, compact && 'text-1sm')}
                        >
                          {t(reason.label)}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </Field>
                )}
              />
            )}

            <Controller
              control={form.control}
              name="message"
              render={({ field }) => (
                <ImageAttachmentTextarea
                  {...field}
                  intake={attachmentIntake}
                  error={attachmentsError?.message ?? null}
                  placeholder={t`Tell us more (optional)`}
                  className={compact ? 'min-h-16' : 'min-h-20'}
                />
              )}
            />
          </div>
          {accountEmail === null && (
            <div className="space-y-2">
              <Controller
                control={form.control}
                name="shareEmail"
                render={({ field }) => (
                  <Field className="flex-row items-center gap-2">
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={(checked) => field.onChange(checked === true)}
                    />
                    <FieldLabel className="font-normal leading-none">
                      <Trans>Share your email for followups</Trans>
                    </FieldLabel>
                  </Field>
                )}
              />

              {shareEmail && (
                <Controller
                  control={form.control}
                  name="email"
                  render={({ field, fieldState }) => (
                    <Field invalid={fieldState.invalid} className="gap-2">
                      <Input
                        {...field}
                        type="email"
                        aria-label={t`Email address`}
                        placeholder={t`you@company.com`}
                        aria-invalid={fieldState.invalid}
                        aria-describedby={fieldState.invalid ? emailErrorId : undefined}
                      />
                      {fieldState.invalid ? (
                        <FieldError id={emailErrorId} match>
                          {fieldState.error?.message}
                        </FieldError>
                      ) : null}
                    </Field>
                  )}
                />
              )}
            </div>
          )}

          <div className="flex justify-end">
            <Button
              type="submit"
              size={compact ? 'sm' : 'default'}
              disabled={form.formState.isSubmitting}
            >
              {form.formState.isSubmitting ? <Trans>Sending</Trans> : <Trans>Send</Trans>}
            </Button>
          </div>
        </>
      )}
    </form>
  );
};
