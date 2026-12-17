// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { zodResolver } from '@hookform/resolvers/zod';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowRight, Check, Mail } from 'lucide-react';
import type { RefObject } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { useKnownSignedInEmail } from '@/cloud-web/shell-data';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogAction,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldControl, FieldError, FieldLabel } from '@/components/ui/base-field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { type SubscribeSource, submitSubscribe } from '@/lib/subscribe';

interface SubscribeValues {
  email: string;
}

export function SubscribeEmailForm({
  source,
  onSubscribed,
  layout = 'inline',
}: {
  source: SubscribeSource;
  onSubscribed: () => void;
  layout?: 'inline' | 'dialog';
}) {
  const { t } = useLingui();
  const accountEmail = useKnownSignedInEmail({ load: true });

  const schema = z.object({
    email: z.email({ error: t`Please enter a valid email address.` }),
  });

  const form = useForm<SubscribeValues>({
    resolver: zodResolver(schema),
    defaultValues: { email: '' },
  });

  const prefilledEmail = useRef<string | null>(null);
  useEffect(() => {
    const current = form.getValues('email');
    const untouched =
      !form.getFieldState('email').isDirty &&
      (current === '' || current === prefilledEmail.current);
    if (!untouched) return;
    const next = accountEmail ?? '';
    prefilledEmail.current = accountEmail;
    if (next === current) return;
    form.setValue('email', next, { shouldValidate: form.getFieldState('email').invalid });
  }, [accountEmail, form]);

  const { isSubmitting } = form.formState;
  const errorId = useId();
  const errorMessage = form.formState.errors.email?.message ?? form.formState.errors.root?.message;
  useFailureToast(form.formState.errors.root?.message ?? null);

  async function onSubmit(values: SubscribeValues) {
    form.clearErrors('root');
    const result = await submitSubscribe(values.email, source);
    if (result.ok) {
      onSubscribed();
      return;
    }
    if (result.reason === 'invalid') {
      form.setError('email', { message: t`Please enter a valid email address.` });
      return;
    }
    if (result.reason === 'unavailable') {
      form.setError('root', { message: t`Subscriptions aren't available right now.` });
      return;
    }
    form.setError('root', { message: t`Something went wrong. Please try again.` });
  }

  if (layout === 'dialog') {
    return (
      <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-6" noValidate>
        <Controller
          control={form.control}
          name="email"
          render={({ field, fieldState }) => (
            <Field invalid={fieldState.invalid}>
              <FieldLabel>
                <Trans>Email</Trans>
              </FieldLabel>
              <FieldControl
                ref={field.ref}
                name={field.name}
                value={field.value}
                onValueChange={field.onChange}
                onBlur={field.onBlur}
                type="email"
                inputMode="email"
                autoComplete="email"
                spellCheck={false}
                placeholder={t`my@email.com`}
                data-testid="subscribe-email"
              />
              {errorMessage ? <FieldError match>{errorMessage}</FieldError> : null}
            </Field>
          )}
        />
        <DialogFooter>
          <DialogCancel disabled={isSubmitting}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <DialogAction type="submit" disabled={isSubmitting} data-testid="subscribe-submit">
            {isSubmitting ? <Spinner aria-hidden="true" /> : null}
            <span>
              <Trans>Subscribe</Trans>
            </span>
          </DialogAction>
        </DialogFooter>
      </form>
    );
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-2" noValidate>
      <Controller
        control={form.control}
        name="email"
        render={({ field, fieldState }) => (
          <InputGroup className="h-10 rounded-xl">
            <InputGroupAddon className="pl-2.5">
              <Mail className="size-4 text-muted-foreground opacity-60" />
            </InputGroupAddon>
            <InputGroupInput
              {...field}
              id={field.name}
              type="email"
              inputMode="email"
              autoComplete="email"
              spellCheck={false}
              placeholder={t`my@email.com`}
              aria-invalid={fieldState.invalid}
              aria-describedby={fieldState.invalid ? errorId : undefined}
              aria-label={t`Email address`}
              data-testid="subscribe-email"
            />
            <Button
              type="submit"
              disabled={isSubmitting}
              size="icon"
              className="mr-1 ml-auto size-8 shrink-0 rounded-lg"
              data-testid="subscribe-submit"
            >
              {isSubmitting ? (
                <>
                  <Spinner className="size-3.5" aria-hidden />
                  <span className="sr-only">
                    <Trans>Subscribing...</Trans>
                  </span>
                </>
              ) : (
                <>
                  <ArrowRight className="size-4" aria-hidden />
                  <span className="sr-only">
                    <Trans>Subscribe</Trans>
                  </span>
                </>
              )}
            </Button>
          </InputGroup>
        )}
      />
      {errorMessage ? (
        <p id={errorId} className="text-sm text-destructive" role="alert">
          {errorMessage}
        </p>
      ) : null}
    </form>
  );
}

export function SubscribeDialog({
  open,
  onOpenChange,
  source,
  onSuccess,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: SubscribeSource;
  onSuccess?: () => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent finalFocus={finalFocus}>
        <SubscribeDialogBody source={source} onSuccess={onSuccess} />
      </DialogContent>
    </Dialog>
  );
}

function SubscribeDialogBody({
  source,
  onSuccess,
}: {
  source: SubscribeSource;
  onSuccess?: () => void;
}) {
  const [subscribed, setSubscribed] = useState(false);
  const successHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (subscribed) successHeadingRef.current?.focus();
  }, [subscribed]);

  return (
    <>
      <DialogHeader className="gap-2">
        <DialogTitle
          ref={successHeadingRef}
          tabIndex={subscribed ? -1 : undefined}
          className="focus:outline-none"
        >
          {subscribed ? (
            <span className="inline-flex flex-row items-center gap-2">
              <Check className="size-4 text-primary" />
              <Trans>You're subscribed!</Trans>
            </span>
          ) : (
            <span>
              <Trans>Stay in the loop</Trans>
            </span>
          )}
        </DialogTitle>
        <DialogDescription role="status">
          {subscribed ? (
            <span>
              <Trans>Thanks for subscribing. Watch your inbox for product updates.</Trans>
            </span>
          ) : (
            <span>
              <Trans>Get product updates in your inbox.</Trans>
            </span>
          )}
        </DialogDescription>
      </DialogHeader>
      {subscribed ? (
        <DialogFooter>
          <DialogCancel variant="default">
            <Trans>Done</Trans>
          </DialogCancel>
        </DialogFooter>
      ) : (
        <SubscribeEmailForm
          source={source}
          layout="dialog"
          onSubscribed={() => {
            setSubscribed(true);
            onSuccess?.();
          }}
        />
      )}
    </>
  );
}
