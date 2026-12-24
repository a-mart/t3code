/* oxlint-disable t3code/no-untranslated-copy -- fork UI ships in English only */
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  forkSecretCollectionLabel,
  isForkSecretSaveTurnItemId,
  type ForkSecretPendingSave,
  type ForkSecretSaveDestinationOption,
} from "@t3tools/contracts/fork/secrets";
import { type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { secretRequestLink, type SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CheckIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  MinusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { WorkLogRow } from "../../components/chat/WorkLog";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../components/ui/input-group";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { Textarea } from "../../components/ui/textarea";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { forkSecrets } from "./secretsAtoms";
import { decodeSaveDestination, encodeSaveDestination } from "./secretsSettings.logic";
import { syncBitwardenAccountAcrossConnectedEnvironments } from "./syncAcrossMachines";

export { isForkSecretSaveTurnItemId };

export function ForkOneTimeSecretBadge({
  delivery,
}: {
  readonly delivery: SecretRequestItem["delivery"];
}) {
  return (
    <Badge variant="secondary" size="sm">
      {delivery === "file" ? "Temporary file (24h)" : "One-time use"}
    </Badge>
  );
}

export function ForkOneTimeSecretButtonLabel({
  delivery,
}: {
  readonly delivery: SecretRequestItem["delivery"];
}) {
  return <>{delivery === "file" ? "Share temporary file" : "Use once"}</>;
}

export function ForkOneTimeSecretPrivacyNote({
  delivery,
  fallback,
}: {
  readonly delivery: SecretRequestItem["delivery"];
  readonly fallback: string;
}) {
  return (
    <>
      {delivery === "file"
        ? fallback
        : "Used once by the agent, never shown in chat and not saved to Bitwarden"}
    </>
  );
}

export function ForkOneTimeAnsweredLabel({
  delivery,
  outcome,
  fallback,
}: {
  readonly delivery: SecretRequestItem["delivery"];
  readonly outcome: "saved" | "declined" | "ended";
  readonly fallback: string;
}) {
  return <>{outcome === "saved" && delivery !== "file" ? "Provided for one-time use" : fallback}</>;
}

function destinationLabel(option: ForkSecretSaveDestinationOption, multiAccount: boolean): string {
  const collection = forkSecretCollectionLabel({
    name: option.collectionName,
    organizationName: option.organizationName,
    kind: option.collectionKind,
  });
  return multiAccount ? `${option.accountLabel} · ${collection}` : collection;
}

function answerFailureMessage(failure: unknown): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    (failure._tag === "ForkSecretsError" || failure._tag === "EnvironmentAuthorizationError") &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return failure.message;
  }
  return "Could not save to Bitwarden. Try again.";
}

export function ForkSaveSecretCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  if (item.secretStatus !== "pending" || props.visibility !== "local") {
    const icon =
      item.secretStatus === "pending" ? (
        <LockIcon className="size-3.5 text-icon-muted" aria-hidden />
      ) : item.secretStatus === "saved" ? (
        <CheckIcon className="size-3.5 text-icon-muted" aria-hidden />
      ) : (
        <MinusIcon className="size-3.5 text-icon-muted" aria-hidden />
      );
    const statusText =
      item.secretStatus === "pending"
        ? "Waiting for Bitwarden save in the original thread"
        : item.secretStatus === "saved"
          ? item.reason.startsWith("Saved to Bitwarden")
            ? item.reason
            : "Saved to Bitwarden"
          : item.secretStatus === "declined"
            ? "Declined saving to Bitwarden"
            : "Bitwarden save request ended";
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={icon}
        label={
          <>
            {item.label} · {statusText}
          </>
        }
      />
    );
  }
  return <PendingForkSaveSecretForm environmentId={props.environmentId} item={item} />;
}

function PendingForkSaveSecretForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const inputId = useId();
  const destId = useId();
  const errorId = useId();
  const privacyId = useId();

  const query = useEnvironmentQuery(
    forkSecrets.pendingSave({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    }),
  );
  const answerSave = useAtomCommand(forkSecrets.answerSave, {
    label: "save secret to Bitwarden",
    // The failure cause holds the request; keep secret values out of logs.
    reportFailure: false,
    reportDefect: false,
  });

  const pending: ForkSecretPendingSave | null = query.data;
  const [selectedDestValue, setSelectedDestValue] = useState<string | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const destinations = pending?.destinations ?? [];
  const uniqueAccountIds = new Set(destinations.map((d) => d.accountId));
  const multiAccount = uniqueAccountIds.size > 1 || (pending?.lockedAccounts.length ?? 0) > 0;
  const defaultDestValue =
    pending?.defaultDestination !== null && pending?.defaultDestination !== undefined
      ? encodeSaveDestination(pending.defaultDestination)
      : null;
  const selectedDestAvailable =
    selectedDestValue !== null &&
    destinations.some((d) => encodeSaveDestination(d) === selectedDestValue);
  // Never silently switch to a different default if the user's explicit selection became locked.
  const resolvedDestValue =
    selectedDestValue !== null
      ? selectedDestAvailable
        ? selectedDestValue
        : null
      : defaultDestValue !== null &&
          destinations.some((d) => encodeSaveDestination(d) === defaultDestValue)
        ? defaultDestValue
        : null;
  const selectedDestUnavailable = selectedDestValue !== null && !selectedDestAvailable;
  const selectedOption =
    resolvedDestValue === null
      ? null
      : (destinations.find((d) => encodeSaveDestination(d) === resolvedDestValue) ?? null);

  const projectOptions = destinations.filter((d) => d.associatedWithProject);
  const otherOptions = destinations.filter((d) => !d.associatedWithProject);

  const needsTypedValue = pending?.mode === "input";
  const canSubmit =
    pending !== null &&
    resolvedDestValue !== null &&
    (!needsTypedValue || secretValue.trim().length > 0);

  const submitSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || inFlight.current || resolvedDestValue === null) return;
    const dest = decodeSaveDestination(resolvedDestValue);
    if (dest === null) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const typed = secretValue;
    // Empty the input while submitting so browsers don't prompt to store it; restore on error so
    // the user can switch collections without retyping.
    if (needsTypedValue) setSecretValue("");
    const result = await answerSave({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: {
          type: "save",
          accountId: dest.accountId,
          collectionId: dest.collectionId,
          ...(needsTypedValue ? { secret: typed } : {}),
        },
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      if (result.value.status === "saved") {
        syncBitwardenAccountAcrossConnectedEnvironments({
          sourceEnvironmentId: props.environmentId,
          email: result.value.accountEmail ?? selectedOption?.accountEmail ?? null,
          serverUrl: result.value.accountServerUrl ?? null,
          eventId: item.id,
        });
      }
      return;
    }
    if (needsTypedValue) setSecretValue(typed);
    if (!isAtomCommandInterrupted(result)) {
      setError(answerFailureMessage(squashAtomCommandFailure(result)));
    }
  };

  const decline = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answerSave({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: { type: "decline" },
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(answerFailureMessage(squashAtomCommandFailure(result)));
    }
  };

  const toggleRevealed = () => {
    const field = passwordInputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };

  const link = secretRequestLink(item);
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const title = pending?.name ?? item.label;
  const reasonText = pending ? pending.reason : item.reason;
  const submitLabel =
    pending?.mode === "command" ? "Generate & save to Bitwarden" : "Save to Bitwarden";

  return (
    <form
      data-v2-item-type={item.type}
      data-fork-secret-save="true"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-info/35 bg-card p-4"
      onSubmit={(event) => void submitSave(event)}
      autoComplete="off"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="info" size="sm">
            <KeyRoundIcon aria-hidden /> Save to Bitwarden
          </Badge>
          {pending ? (
            <>
              <Badge variant="outline" size="sm">
                {pending.kind === "note" ? "Secure note" : "Login"}
              </Badge>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
                {pending.alias}
              </code>
            </>
          ) : null}
        </div>
        <label htmlFor={inputId} className="text-sm font-medium text-foreground">
          {title}
        </label>
        {pending?.username ? (
          <p className="text-xs text-muted-foreground">
            Username: <span className="font-mono text-foreground">{pending.username}</span>
          </p>
        ) : null}
        {reasonText && reasonText.trim() ? (
          <p className="text-sm wrap-anywhere text-muted-foreground">{reasonText}</p>
        ) : null}
      </div>

      {link !== null ? (
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <Button
            variant="outline"
            size="sm"
            render={<a href={link.href} target="_blank" rel="noopener noreferrer" />}
          >
            Open {link.host}
            <ExternalLinkIcon aria-hidden />
          </Button>
          {item.url !== undefined ? (
            <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{item.url}</p>
          ) : null}
        </div>
      ) : null}

      {pending === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {query.error ? (
            <>
              <span>Could not load Bitwarden save details.</span>
              <Button type="button" size="xs" variant="outline" onClick={query.refresh}>
                <RefreshCwIcon /> Retry
              </Button>
            </>
          ) : query.isSuccess ? (
            <span>This Bitwarden save request has ended.</span>
          ) : (
            <>
              <Spinner /> Loading Bitwarden destination…
            </>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={destId} className="text-xs font-medium text-muted-foreground">
                Save to Bitwarden account & collection or folder
              </label>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label="Refresh unlocked accounts"
                disabled={submitting}
                onClick={query.refresh}
              >
                <RefreshCwIcon />
              </Button>
            </div>
            <Select
              value={resolvedDestValue ?? ""}
              disabled={submitting || destinations.length === 0}
              onValueChange={(value) => {
                setSelectedDestValue(value);
                setError(null);
              }}
            >
              <SelectTrigger id={destId} size="sm">
                <SelectValue>
                  {selectedOption
                    ? destinationLabel(selectedOption, multiAccount)
                    : "Choose an account and collection or folder…"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {projectOptions.length > 0 ? (
                  <SelectGroup>
                    <SelectGroupLabel>This project's collections & folders</SelectGroupLabel>
                    {projectOptions.map((option) => {
                      const val = encodeSaveDestination(option);
                      return (
                        <SelectItem key={val} value={val}>
                          {destinationLabel(option, multiAccount)}
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                ) : null}
                {otherOptions.length > 0 ? (
                  <SelectGroup>
                    {projectOptions.length > 0 ? (
                      <SelectGroupLabel>Other unlocked collections & folders</SelectGroupLabel>
                    ) : null}
                    {otherOptions.map((option) => {
                      const val = encodeSaveDestination(option);
                      return (
                        <SelectItem key={val} value={val}>
                          {destinationLabel(option, multiAccount)}
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                ) : null}
              </SelectPopup>
            </Select>
            {selectedDestUnavailable ? (
              <p className="text-2xs text-warning-foreground">
                Your previously chosen destination is no longer unlocked. Select another account and
                collection before saving.
              </p>
            ) : null}
            {pending.lockedAccounts.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                Locked accounts not shown: {pending.lockedAccounts.join(", ")}. Unlock in Settings →
                Secrets, then refresh.
              </p>
            ) : null}
          </div>

          {pending.mode === "input" ? (
            pending.kind === "note" ? (
              <Textarea
                id={inputId}
                rows={4}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                data-bwignore
                placeholder={item.placeholder ?? "Paste the secret note or private key"}
                value={secretValue}
                disabled={submitting}
                aria-invalid={error !== null || undefined}
                aria-describedby={describedBy}
                onChange={(event) => {
                  setSecretValue(event.currentTarget.value);
                  setError(null);
                }}
              />
            ) : (
              <InputGroup>
                <InputGroupInput
                  ref={passwordInputRef}
                  id={inputId}
                  type={revealed ? "text" : "password"}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore
                  data-lpignore="true"
                  data-bwignore
                  placeholder={item.placeholder ?? "Enter or paste the secret to save"}
                  value={secretValue}
                  disabled={submitting}
                  aria-invalid={error !== null || undefined}
                  aria-describedby={describedBy}
                  onChange={(event) => {
                    setSecretValue(event.currentTarget.value);
                    setError(null);
                  }}
                />
                <InputGroupAddon align="inline-end">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={revealed ? "Hide secret" : "Show secret"}
                    aria-pressed={revealed}
                    disabled={submitting}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={toggleRevealed}
                  >
                    {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
                  </Button>
                </InputGroupAddon>
              </InputGroup>
            )
          ) : pending.mode === "command" ? (
            <div className="grid gap-1 rounded-lg border border-border/60 bg-muted/40 px-3 py-2">
              <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <TerminalIcon className="size-3.5" aria-hidden />
                Generated by command after approval
              </p>
              <code className="font-mono text-xs break-all whitespace-pre-wrap text-foreground">
                {pending.commandPreview}
              </code>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Approve to save the secret you already entered into the selected Bitwarden collection
              or folder.
            </p>
          )}
        </>
      )}

      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p
          id={privacyId}
          className="flex min-w-0 grow basis-52 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
          Saved to Bitwarden and granted to this project, never shown to the agent
        </p>
        {pending === null && query.isSuccess ? null : (
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={submitting}
              onClick={() => void decline()}
            >
              Decline
            </Button>
            <Button type="submit" disabled={submitting || !canSubmit}>
              {submitting ? <Spinner /> : <KeyRoundIcon aria-hidden />}
              {submitLabel}
            </Button>
          </div>
        )}
      </div>
    </form>
  );
}
