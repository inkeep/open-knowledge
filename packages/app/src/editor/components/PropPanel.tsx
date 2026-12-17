import type { PropDef } from '@inkeep/openknowledge-core/registry/types';
import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, Clock, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Switch } from '@/components/ui/base-switch';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { BoardSrcPicker } from '@/editor/components/BoardSrcPicker.tsx';
import { ColorPickerInput } from '@/editor/components/ColorPickerInput.tsx';
import { DocumentAutocomplete } from '@/editor/components/DocumentAutocomplete.tsx';
import { IconPickerInput } from '@/editor/components/IconPickerInput.tsx';
import { MirrorSourceAutocomplete } from '@/editor/components/MirrorSourceAutocomplete.tsx';
import { SrcAutocomplete } from '@/editor/components/SrcAutocomplete.tsx';
import { WikiEmbedTargetPicker } from '@/editor/components/WikiEmbedTargetPicker.tsx';
import { uploadsWhileSettingUpMessage } from '@/editor/image-upload/upload-admission.ts';
import { type UploadOwner, useUploadAction } from '@/editor/image-upload/use-upload-action.ts';
import type { JsxComponentDescriptor } from '@/editor/registry/types.ts';
import { authoredText } from '@/editor/utils/authored-text.ts';
import { getAutoFocusedPropName, humanizePropName } from '@/editor/utils/editor-strings.ts';
import {
  cssLengthValidationMessage,
  validateCssLength,
} from '@/editor/utils/validate-css-length.ts';
import {
  mediaKindForAccept,
  mediaUrlValidationMessage,
  validateMediaUrl,
} from '@/editor/utils/validate-media-url.ts';
import { useFileOpsCapabilities, useFileOpsWaitForSetup } from '@/lib/file-ops-capability-store.ts';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability.ts';
import { toast } from '@/lib/toast';
import { LazyCodeMirrorPropInput } from './lazy-code-mirror-surfaces.tsx';

function advancedOpenStateKey(descriptorName: string): string {
  return `ok.propPanel.advanced.${descriptorName}`;
}

const UNSET_ENUM_CHOICE = 'ok-unset';

export function emptyStringRemovesProp(propDef: PropDef | undefined): boolean {
  if (propDef === undefined) return true;
  const hasDefault = 'defaultValue' in propDef && propDef.defaultValue !== undefined;
  return !propDef.required && !hasDefault;
}

export function readAdvancedOpenState(descriptorName: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(advancedOpenStateKey(descriptorName)) === 'true';
  } catch {
    return false;
  }
}

export function persistAdvancedOpenState(descriptorName: string, open: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(advancedOpenStateKey(descriptorName), open ? 'true' : 'false');
  } catch {}
}

export function countAdvancedSet(
  advancedProps: PropDef[],
  values: Record<string, unknown>,
): number {
  let count = 0;
  for (const p of advancedProps) {
    const current = values[p.name];
    const declaredDefault = 'defaultValue' in p ? p.defaultValue : undefined;
    if (current !== undefined && current !== declaredDefault) count += 1;
  }
  return count;
}

export function settleFocusedProp(): void {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused.closest('[data-prop-panel]') !== null) {
    focused.blur();
  }
}

export interface PropUploadTarget extends UploadOwner {
  readonly release: () => void;
}

interface PropPanelProps {
  descriptor: JsxComponentDescriptor;
  values: Record<string, unknown>;
  onChange: (propName: string, value: unknown) => void;
  pickUploadTarget?: (propName: string) => PropUploadTarget;
  onDismiss?: () => void;
  focusProp?: string;
}

export function PropPanel({
  descriptor,
  values,
  onChange,
  pickUploadTarget,
  onDismiss,
  focusProp,
}: PropPanelProps) {
  const editableProps = descriptor.props.filter(
    (p) => !('hidden' in p && p.hidden) && p.hideWhen?.(values) !== true && p.type !== 'reactnode',
  );

  const commonProps = editableProps.filter((p) => !('advanced' in p && p.advanced));
  const advancedProps = editableProps.filter((p) => 'advanced' in p && p.advanced);
  const advancedSetCount = countAdvancedSet(advancedProps, values);
  const autoFocusedPropName = focusProp ?? getAutoFocusedPropName(descriptor.props);

  const [advancedOpen, setAdvancedOpen] = useState(() => readAdvancedOpenState(descriptor.name));

  if (editableProps.length === 0) return null;

  return (
    <div data-prop-panel="" className="flex flex-col gap-4 py-2 text-sm">
      {commonProps.map((propDef) => (
        <PropControl
          key={propDef.name}
          propDef={propDef}
          value={values[propDef.name]}
          values={values}
          onChange={(v) => onChange(propDef.name, v)}
          pickUploadTarget={pickUploadTarget}
          onDismiss={onDismiss}
          isAutoFocused={propDef.name === autoFocusedPropName}
        />
      ))}
      {advancedProps.length > 0 && (
        <>
          <div className="my-1 border-t border-border" />
          <Collapsible
            open={advancedOpen}
            onOpenChange={(o) => {
              setAdvancedOpen(o);
              persistAdvancedOpenState(descriptor.name, o);
            }}
          >
            <CollapsibleTrigger
              data-prop-panel-advanced-trigger=""
              className="group flex w-full items-center justify-between rounded px-1 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground uppercase font-mono"
            >
              <span className="flex items-center gap-1.5">
                <ChevronDown className="size-3 -rotate-90 transition-transform group-data-panel-open:rotate-0" />
                <Trans>Advanced</Trans>
              </span>
              {advancedSetCount > 0 && (
                <Badge variant="secondary" data-prop-panel-advanced-count="">
                  {advancedSetCount}
                </Badge>
              )}
            </CollapsibleTrigger>
            <CollapsibleContent className="flex flex-col gap-4 pt-2">
              {advancedProps.map((propDef) => (
                <PropControl
                  key={propDef.name}
                  propDef={propDef}
                  value={values[propDef.name]}
                  values={values}
                  onChange={(v) => onChange(propDef.name, v)}
                  pickUploadTarget={pickUploadTarget}
                  onDismiss={onDismiss}
                  isAutoFocused={propDef.name === autoFocusedPropName}
                />
              ))}
            </CollapsibleContent>
          </Collapsible>
        </>
      )}
    </div>
  );
}

function assertUnreachable(x: never): never {
  throw new Error(`PropPanel: unhandled PropDef type ${JSON.stringify(x)}`);
}

function PropControl({
  propDef,
  value,
  values,
  onChange,
  pickUploadTarget,
  onDismiss,
  isAutoFocused,
}: {
  propDef: PropDef;
  value: unknown;
  values: Record<string, unknown>;
  onChange: (value: unknown) => void;
  pickUploadTarget?: (propName: string) => PropUploadTarget;
  onDismiss?: () => void;
  isAutoFocused: boolean;
}) {
  const fileOps = useFileOpsCapabilities();
  const fileOpsWaitForSetup = useFileOpsWaitForSetup();
  const handleDismissKeyDown = onDismiss
    ? (e: React.KeyboardEvent) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onDismiss();
        }
      }
    : undefined;
  switch (propDef.type) {
    case 'reactnode':
      return null;
    case 'string': {
      const stringId = `prop-${propDef.name}`;
      const accept = propDef.accept;
      const mediaKind = accept === undefined ? undefined : mediaKindForAccept(accept);
      const uploadOffered = accept !== undefined && accept.length > 0;
      const uploadRefused = uploadOffered && !fileOps.upload;
      const showUpload = uploadOffered && !uploadRefused;
      const treatEmptyAsUndefined = emptyStringRemovesProp(propDef);
      const stringValue = authoredText(value);

      if (propDef.language) {
        const labelId = `${stringId}-label`;
        return (
          <div className="flex flex-col gap-1">
            <label id={labelId} htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <LazyCodeMirrorPropInput
              id={stringId}
              ariaLabelledBy={labelId}
              value={stringValue}
              language={propDef.language}
              onChange={(next) => {
                if (next === '' && treatEmptyAsUndefined) {
                  onChange(undefined);
                  return;
                }
                onChange(next);
              }}
              autoFocus={isAutoFocused}
            />
          </div>
        );
      }

      if (propDef.iconPicker) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <IconPickerInput
              id={stringId}
              value={stringValue}
              onChange={(next) => {
                if (next === '' && treatEmptyAsUndefined) {
                  onChange(undefined);
                  return;
                }
                onChange(next);
              }}
              autoFocus={isAutoFocused}
            />
          </div>
        );
      }

      if (propDef.colorPicker) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <ColorPickerInput
              id={stringId}
              value={stringValue}
              onChange={(next) => {
                if (next === '' && treatEmptyAsUndefined) {
                  onChange(undefined);
                  return;
                }
                onChange(next);
              }}
              autoFocus={isAutoFocused}
            />
          </div>
        );
      }

      const emitString = (next: string) => {
        onChange(next === '' && treatEmptyAsUndefined ? undefined : next);
      };

      if (propDef.documentPicker) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <DocumentAutocomplete
              id={stringId}
              value={stringValue}
              onChange={emitString}
              onSubmit={onDismiss}
              autoFocus={isAutoFocused}
              dataPropAutofocus={isAutoFocused ? '' : undefined}
              className="h-7 text-sm"
            />
          </div>
        );
      }

      if (propDef.boardPicker) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <BoardSrcPicker
              id={stringId}
              value={stringValue}
              onChange={emitString}
              onSubmit={onDismiss}
              autoFocus={isAutoFocused}
              dataPropAutofocus={isAutoFocused ? '' : undefined}
              className="h-7 text-sm"
            />
          </div>
        );
      }

      if (propDef.mirrorSourcePicker !== undefined) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <MirrorSourceAutocomplete
              id={stringId}
              documentPath={authoredText(values[propDef.mirrorSourcePicker])}
              value={stringValue}
              onChange={emitString}
              onSubmit={onDismiss}
              autoFocus={isAutoFocused}
              dataPropAutofocus={isAutoFocused ? '' : undefined}
              className="h-7 text-sm"
            />
          </div>
        );
      }

      if (propDef.wikiEmbedPicker !== undefined) {
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <WikiEmbedTargetPicker
              id={stringId}
              fileKind={propDef.wikiEmbedPicker}
              value={stringValue}
              onChange={emitString}
              onSubmit={onDismiss}
              className="h-7 text-sm"
            />
          </div>
        );
      }

      if (propDef.cssLengthInput) {
        const cssValidation = validateCssLength(stringValue);
        const cssError = cssValidation.valid ? null : cssLengthValidationMessage(cssValidation);
        return (
          <div className="flex flex-col gap-1">
            <label htmlFor={stringId} className="text-xs text-muted-foreground">
              {humanizePropName(propDef.name)}
            </label>
            <div>
              <Input
                id={stringId}
                type="text"
                value={stringValue}
                placeholder="100px, 50%, 26rem, auto"
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw === '' && treatEmptyAsUndefined) {
                    onChange(undefined);
                    return;
                  }
                  onChange(raw);
                }}
                onKeyDown={handleDismissKeyDown}
                autoFocus={isAutoFocused}
                data-prop-autofocus={isAutoFocused ? '' : undefined}
                aria-invalid={cssError !== null ? true : undefined}
                aria-describedby={cssError !== null ? `${stringId}-error` : undefined}
                className="h-7 text-sm"
                data-prop-css-length-input=""
              />
              <p
                id={`${stringId}-error`}
                data-prop-css-length-error=""
                className="mt-1 text-xs text-destructive empty:mt-0"
                aria-live="polite"
              >
                {cssError}
              </p>
            </div>
          </div>
        );
      }

      const mediaValidation =
        mediaKind !== undefined ? validateMediaUrl(stringValue, mediaKind) : null;
      const mediaErrorMessage =
        mediaValidation !== null &&
        !mediaValidation.valid &&
        mediaKind !== undefined &&
        stringValue.trim().length > 0
          ? mediaUrlValidationMessage(mediaValidation, mediaKind)
          : null;
      const describedBy =
        [
          uploadRefused ? `${stringId}-cloud-upload` : undefined,
          mediaErrorMessage !== null ? `${stringId}-error` : undefined,
        ]
          .filter((id) => id !== undefined)
          .join(' ') || undefined;

      return (
        <div className="flex flex-col gap-1">
          <label htmlFor={stringId} className="text-xs text-muted-foreground">
            {humanizePropName(propDef.name)}
          </label>
          <div className="flex flex-col gap-1.5">
            {accept !== undefined ? (
              <SrcAutocomplete
                id={stringId}
                value={stringValue}
                onChange={(raw) => {
                  if (raw === '' && treatEmptyAsUndefined) {
                    onChange(undefined);
                    return;
                  }
                  onChange(raw);
                }}
                onSubmit={onDismiss}
                accept={accept}
                autoFocus={isAutoFocused}
                dataPropAutofocus={isAutoFocused ? '' : undefined}
                ariaInvalid={mediaErrorMessage !== null ? true : undefined}
                ariaDescribedBy={describedBy}
                className="h-7 text-sm"
              />
            ) : (
              <Input
                id={stringId}
                type="text"
                value={stringValue}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw === '' && treatEmptyAsUndefined) {
                    onChange(undefined);
                    return;
                  }
                  onChange(raw);
                }}
                onKeyDown={handleDismissKeyDown}
                autoFocus={isAutoFocused}
                data-prop-autofocus={isAutoFocused ? '' : undefined}
                aria-invalid={mediaErrorMessage !== null ? true : undefined}
                aria-describedby={describedBy}
                className="h-7 text-sm"
              />
            )}
            {showUpload && (
              <PropUploadButton
                accept={accept}
                value={stringValue}
                onUploaded={(url) => onChange(url)}
                pickTarget={pickUploadTarget && (() => pickUploadTarget(propDef.name))}
              />
            )}
          </div>
          {uploadRefused && (
            <p
              id={`${stringId}-cloud-upload`}
              data-prop-cloud-upload-restriction=""
              className="text-xs text-muted-foreground"
            >
              {fileOpsWaitForSetup
                ? uploadsWhileSettingUpMessage()
                : t`Files can't be uploaded on this server. Paste a URL instead.`}
            </p>
          )}
          {mediaErrorMessage !== null && (
            <p
              id={`${stringId}-error`}
              data-prop-media-error=""
              className="text-xs text-destructive"
              aria-live="polite"
            >
              {mediaErrorMessage}
            </p>
          )}
        </div>
      );
    }

    case 'boolean': {
      const boolId = `prop-${propDef.name}`;
      const boolLabel = humanizePropName(propDef.name);
      return (
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={boolId} className="text-xs text-muted-foreground">
            {boolLabel}
          </label>
          <Switch
            id={boolId}
            checked={Boolean(value ?? propDef.defaultValue)}
            onCheckedChange={(checked) => onChange(checked)}
          />
        </div>
      );
    }

    case 'enum': {
      const enumId = `prop-${propDef.name}`;
      const unsetChoice = propDef.unsetChoice === true;
      const unsetChoiceLabel = propDef.unsetChoiceLabel === 'default' ? t`Default` : t`None`;
      const enumValue = unsetChoice
        ? typeof value === 'string' && value !== ''
          ? value
          : UNSET_ENUM_CHOICE
        : ((value as string) ?? propDef.defaultValue ?? propDef.enumValues[0] ?? '');
      const enumChoices = [
        ...(unsetChoice ? [{ value: UNSET_ENUM_CHOICE, label: unsetChoiceLabel }] : []),
        ...propDef.enumValues.map((v) => ({ value: v, label: v })),
      ];
      return (
        <div className="flex flex-col gap-1">
          <label htmlFor={enumId} className="text-xs text-muted-foreground">
            {humanizePropName(propDef.name)}
          </label>
          <Select
            value={enumValue}
            items={enumChoices}
            onValueChange={(next) => {
              if (next === null || next === enumValue) return;
              onChange(next === UNSET_ENUM_CHOICE ? undefined : next);
            }}
          >
            <SelectTrigger id={enumId} size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start" positionerClassName="z-70">
              {enumChoices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      );
    }

    case 'number': {
      const numberId = `prop-${propDef.name}`;
      return (
        <div className="flex flex-col gap-1">
          <label htmlFor={numberId} className="text-xs text-muted-foreground">
            {humanizePropName(propDef.name)}
          </label>
          <Input
            id={numberId}
            type="number"
            inputMode="numeric"
            value={value != null ? String(value) : ''}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '') {
                onChange(undefined);
                return;
              }
              if (raw === '-') return;
              const num = Number(raw);
              if (!Number.isNaN(num)) onChange(num);
            }}
            onKeyDown={handleDismissKeyDown}
            className="h-7 text-sm"
          />
        </div>
      );
    }

    default:
      return assertUnreachable(propDef);
  }
}

function PropUploadButton({
  accept,
  value,
  onUploaded,
  pickTarget,
}: {
  accept: readonly string[];
  value: string;
  onUploaded: (url: string) => void;
  pickTarget?: () => PropUploadTarget;
}) {
  const { i18n } = useLingui();
  const action = useUploadAction({
    entry: 'property',
    value,
    accept,
    onUploaded,
    onFailed: (message) => toast.show({ title: message, tone: 'error' }),
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const { Icon, label } =
    action.state.kind === 'waiting'
      ? { Icon: Clock, label: i18n._(WAITING_TO_UPLOAD_MESSAGE) }
      : action.state.kind === 'uploading'
        ? { Icon: Spinner, label: <Trans>Uploading</Trans> }
        : { Icon: Upload, label: <Trans>Upload from computer</Trans> };
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={accept.join(',')}
        className="hidden"
        data-prop-upload-input=""
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const pick = pickTarget?.();
          await action.upload(file, pick);
          pick?.release();
          if (inputRef.current) inputRef.current.value = '';
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={action.busy || undefined}
        data-prop-upload-trigger=""
        className="h-7 w-full justify-center gap-1.5 px-2 text-xs aria-disabled:opacity-50"
        onClick={() => {
          if (!action.busy && !refuseOverStorageLimit(['upload'])) inputRef.current?.click();
        }}
      >
        <Icon className="size-3.5" aria-hidden="true" />
        <span>{label}</span>
      </Button>
      <span role="status" aria-live="polite" className="sr-only" data-prop-upload-status="">
        {action.busy && <span>{label}</span>}
      </span>
    </>
  );
}
