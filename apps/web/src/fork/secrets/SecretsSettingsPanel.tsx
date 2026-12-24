/* oxlint-disable t3code/no-untranslated-copy -- fork settings ship in English only */
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  forkSecretAccountDisplayName,
  forkSecretCollectionGrant,
  forkSecretCollectionLabel,
  type ForkSecretGrant,
  type ForkSecretItem,
  type ForkSecretsAccountState,
  type ForkSecretsCollectionProjectToggle,
  type ForkSecretsConfigureInput,
  type ForkSecretsDocker,
  type ForkSecretsSaveDestination,
  type ForkSecretsState,
} from "@t3tools/contracts/fork/secrets";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  LogOutIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  StickyNoteIcon,
  TerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type FormEvent, type ReactElement, type ReactNode } from "react";

import { cn } from "../../lib/utils";

import { SecretInput } from "../../components/settings/SecretInput";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { mSource } from "gt-react";
import { forkSecrets } from "./secretsAtoms";
import {
  BITWARDEN_SERVERS,
  addProjectsToGrant,
  aliasProblem,
  bitwardenServerChoice,
  decodeSaveDestination,
  effectiveItemGrant,
  encodeSaveDestination,
  findProjectAliasCollisions,
  grantSummary,
  groupSecretsByAccountCollection,
  inheritedCollectionGrant,
  resolveAutoSaveDestination,
  saveDestinationChoices,
  serverHost,
  toggleProjectGrant,
  unlockTransportProblem,
  type BitwardenServerChoice,
  type UnlockTransportProblem,
} from "./secretsSettings.logic";

const ITEM_FILTER_THRESHOLD = 8;

type Outcome = { readonly ok: true } | { readonly ok: false; readonly message: string | null };

interface ProjectOption {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

function InstantPathTooltip({
  path,
  side = "left",
  render,
  children,
}: {
  readonly path: string;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly render: ReactElement;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip disabled={!path}>
      <TooltipTrigger delay={0} closeDelay={0} render={render}>
        {children}
      </TooltipTrigger>
      <TooltipPopup side={side} variant="path" instantPosition>
        {path}
      </TooltipPopup>
    </Tooltip>
  );
}

function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error && failure.message
    ? failure.message
    : "Something went wrong. Try again.";
}

export function SecretsSettingsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { environment } = useSettingsScope();
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const query = useEnvironmentQuery(
    canManage ? forkSecrets.state({ environmentId, input: {} }) : null,
  );
  // Mutations return the new state; show it until a newer query result arrives.
  const [snapshot, setSnapshot] = useState<{
    readonly state: ForkSecretsState;
    readonly at: number;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const projectOptions: ReadonlyArray<ProjectOption> = projects.map((project) => ({
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot ?? "",
  }));
  const commands = {
    configure: useAtomCommand(forkSecrets.configure, {
      label: "secrets settings",
      reportFailure: false,
    }),
    addAccount: useAtomCommand(forkSecrets.addAccount, {
      label: "add Bitwarden account",
      reportFailure: false,
    }),
    updateAccount: useAtomCommand(forkSecrets.updateAccount, {
      label: "update Bitwarden account",
      reportFailure: false,
    }),
    removeAccount: useAtomCommand(forkSecrets.removeAccount, {
      label: "remove Bitwarden account",
      reportFailure: false,
    }),
    unlock: useAtomCommand(forkSecrets.unlock, { label: "unlock Bitwarden", reportFailure: false }),
    lock: useAtomCommand(forkSecrets.lock, { label: "lock Bitwarden", reportFailure: false }),
    logout: useAtomCommand(forkSecrets.logout, {
      label: "log out of Bitwarden",
      reportFailure: false,
    }),
    sync: useAtomCommand(forkSecrets.sync, { label: "sync Bitwarden", reportFailure: false }),
    setCollections: useAtomCommand(forkSecrets.setCollections, {
      label: "choose Bitwarden collections",
      reportFailure: false,
    }),
    updateCollection: useAtomCommand(forkSecrets.updateCollection, {
      label: "update collection projects",
      reportFailure: false,
    }),
    updateItem: useAtomCommand(forkSecrets.updateItem, {
      label: "update secret",
      reportFailure: false,
    }),
    setProjectSaveDestination: useAtomCommand(forkSecrets.setProjectSaveDestination, {
      label: "update project save destination",
      reportFailure: false,
    }),
    installCli: useAtomCommand(forkSecrets.installCli, {
      label: "install the Bitwarden CLI",
      reportFailure: false,
    }),
    installSandbox: useAtomCommand(forkSecrets.installSandbox, {
      label: "install the sandbox",
      reportFailure: false,
    }),
  };

  const state =
    snapshot !== null && (query.data === null || snapshot.at >= query.dataUpdatedAt)
      ? snapshot.state
      : query.data;
  const environmentLabel = environment?.label ?? "this environment";
  const transportProblem =
    environment === null ? null : unlockTransportProblem(environment.entry, prepared);

  const run = async (
    label: string,
    execute: () => Promise<AtomCommandResult<ForkSecretsState, unknown>>,
  ): Promise<Outcome> => {
    setBusy(label);
    const result = await execute();
    setBusy(null);
    if (result._tag === "Success") {
      setSnapshot({ state: result.value, at: Date.now() });
      return { ok: true };
    }
    if (!isAtomCommandInterrupted(result)) query.refresh();
    return { ok: false, message: failureMessage(result) };
  };

  if (!canManage) {
    return (
      <SettingsPageContainer>
        <Notice title="Settings permission needed">
          This connection can't manage secrets on {environmentLabel}. Pair with settings access to
          connect Bitwarden.
        </Notice>
      </SettingsPageContainer>
    );
  }
  if (state === null) {
    return (
      <SettingsPageContainer>
        {query.error ? (
          <Notice
            title="Secrets aren't available here"
            action={<RetryButton onClick={query.refresh} />}
          >
            {environmentLabel} didn't answer the secrets request. It may run a T3 build without
            Bitwarden secrets. ({query.error})
          </Notice>
        ) : (
          <div className="flex items-center gap-2 px-4 text-sm text-muted-foreground">
            <Spinner /> Checking Bitwarden on {environmentLabel}…
          </div>
        )}
      </SettingsPageContainer>
    );
  }
  if (!state.secureCommandsSupported) {
    return (
      <SettingsPageContainer>
        <Notice title="Not available on Windows hosts">
          Agents run secret-backed commands with bash, so secrets work on macOS and Linux hosts.
        </Notice>
      </SettingsPageContainer>
    );
  }

  const env = { environmentId };
  const hasAnySyncedOrItems = state.accounts.some(
    (account) => account.items.length > 0 || account.selectedCollections.length > 0,
  );

  return (
    <SettingsPageContainer>
      <BitwardenAccountsSection
        state={state}
        projects={projectOptions}
        environmentLabel={environmentLabel}
        transportProblem={transportProblem}
        busy={busy}
        onRefresh={query.refresh}
        onConfigure={(input) => run("configure", () => commands.configure({ ...env, input }))}
        onInstallCli={() => run("install", () => commands.installCli({ ...env, input: {} }))}
        onAddAccount={(input) => run("add-account", () => commands.addAccount({ ...env, input }))}
        onUpdateAccount={(input) =>
          run(`update-account:${input.accountId}`, () => commands.updateAccount({ ...env, input }))
        }
        onRemoveAccount={async (account) => {
          const name = forkSecretAccountDisplayName(account);
          const message = `Remove Bitwarden account "${name}" from ${environmentLabel}?\nThis logs out this account on ${environmentLabel} and clears its synced collections and grants.`;
          const confirmed =
            (await requestConfirmDialog(message, { variant: "destructive" })) ??
            window.confirm(message);
          if (!confirmed) return { ok: false, message: null };
          return run(`remove:${account.id}`, () =>
            commands.removeAccount({ ...env, input: { accountId: account.id } }),
          );
        }}
        onUnlock={(accountId, password) =>
          run(`unlock:${accountId}`, () =>
            commands.unlock({ ...env, input: { accountId, password } }),
          )
        }
        onLock={(accountId) =>
          run(`lock:${accountId}`, () => commands.lock({ ...env, input: { accountId } }))
        }
        onLogout={async (account) => {
          const name = forkSecretAccountDisplayName(account);
          const message = `Log out of "${name}" on ${environmentLabel}?\nAgents lose access to its secrets until you sign in again. Collections and grants are kept.`;
          const confirmed =
            (await requestConfirmDialog(message, { variant: "destructive" })) ??
            window.confirm(message);
          if (!confirmed) return { ok: false, message: null };
          return run(`logout:${account.id}`, () =>
            commands.logout({ ...env, input: { accountId: account.id } }),
          );
        }}
        onSync={(accountId) =>
          run(`sync:${accountId}`, () => commands.sync({ ...env, input: { accountId } }))
        }
        onSetCollections={(accountId, collectionIds) =>
          run(`collections:${accountId}`, () =>
            commands.setCollections({ ...env, input: { accountId, collectionIds } }),
          )
        }
        onUpdateCollection={(accountId, collectionId, update) =>
          run(`collection-grant:${accountId}:${collectionId}`, () =>
            commands.updateCollection({ ...env, input: { accountId, collectionId, ...update } }),
          )
        }
      />
      {hasAnySyncedOrItems ? (
        <SecretsSection
          state={state}
          projects={projectOptions}
          onUpdate={(input) =>
            run(`item:${input.accountId}:${input.itemId}`, () =>
              commands.updateItem({ ...env, input }),
            )
          }
        />
      ) : null}
      <AgentsSection
        state={state}
        projects={projectOptions}
        busy={busy}
        onConfigure={(input) => run("configure", () => commands.configure({ ...env, input }))}
        onSetProjectSaveDestination={(projectId, destination) =>
          run(`project-save:${projectId}`, () =>
            commands.setProjectSaveDestination({ ...env, input: { projectId, destination } }),
          )
        }
        onInstallSandbox={() =>
          run("install-sandbox", () => commands.installSandbox({ ...env, input: {} }))
        }
        onRefresh={query.refresh}
      />
    </SettingsPageContainer>
  );
}

function Notice({
  title,
  children,
  action,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{children}</p>
        {action ? <div className="pt-2">{action}</div> : null}
      </AlertDescription>
    </Alert>
  );
}

function RetryButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <Button size="xs" variant="outline" onClick={onClick}>
      <RefreshCwIcon /> Check again
    </Button>
  );
}

function FormError({ message }: { readonly message: string | null }) {
  return message ? (
    <p role="alert" className="text-xs text-destructive">
      {message}
    </p>
  ) : null;
}

function CopyableCommand({ command }: { readonly command: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/40 py-1.5 ps-3 pe-1.5">
      <code className="min-w-0 flex-1 py-0.5 font-mono text-xs leading-5 break-all text-foreground">
        {command}
      </code>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={isCopied ? "Copied" : "Copy command"}
        onClick={() => copyToClipboard(command, undefined)}
      >
        {isCopied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}

function DisclosureToggle({
  open,
  onToggle,
  children,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={onToggle}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
      />
      {children}
    </button>
  );
}

function accountStatusBadge(status: ForkSecretsAccountState["status"]) {
  switch (status) {
    case "ready":
      return (
        <Badge variant="success">
          <LockOpenIcon aria-hidden /> Unlocked
        </Badge>
      );
    case "locked":
      return (
        <Badge variant="warning">
          <LockIcon aria-hidden /> Locked
        </Badge>
      );
    case "unauthenticated":
      return <Badge variant="secondary">Not signed in</Badge>;
  }
}

interface BitwardenAccountsSectionProps {
  readonly state: ForkSecretsState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly environmentLabel: string;
  readonly transportProblem: UnlockTransportProblem | null;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onConfigure: (input: ForkSecretsConfigureInput) => Promise<Outcome>;
  readonly onInstallCli: () => Promise<Outcome>;
  readonly onAddAccount: (input: {
    readonly label?: string | null;
    readonly serverUrl?: string | null;
  }) => Promise<Outcome>;
  readonly onUpdateAccount: (input: {
    readonly accountId: string;
    readonly label?: string | null;
    readonly serverUrl?: string | null;
    readonly keepUnlocked?: boolean;
  }) => Promise<Outcome>;
  readonly onRemoveAccount: (account: ForkSecretsAccountState) => Promise<Outcome>;
  readonly onUnlock: (accountId: string, password: string) => Promise<Outcome>;
  readonly onLock: (accountId: string) => Promise<Outcome>;
  readonly onLogout: (account: ForkSecretsAccountState) => Promise<Outcome>;
  readonly onSync: (accountId: string) => Promise<Outcome>;
  readonly onSetCollections: (
    accountId: string,
    collectionIds: ReadonlyArray<string>,
  ) => Promise<Outcome>;
  readonly onUpdateCollection: (
    accountId: string,
    collectionId: string,
    update:
      | { readonly grant: ForkSecretGrant }
      | { readonly projectToggle: ForkSecretsCollectionProjectToggle },
  ) => Promise<Outcome>;
}

function BitwardenAccountsSection(props: BitwardenAccountsSectionProps) {
  const searchableSetting = useSearchableSetting();
  const { state } = props;
  const [adding, setAdding] = useState(false);
  const cliReady = state.cliStatus === "ready";

  return (
    <SettingsSection
      {...searchableSetting("fork-secrets-bitwarden")}
      title="Password manager"
      icon={<KeyRoundIcon className="size-3.5" />}
      headerAction={
        cliReady ? (
          <Button
            size="xs"
            variant="outline"
            disabled={props.busy !== null}
            onClick={() => setAdding((open) => !open)}
          >
            <PlusIcon /> {adding ? "Cancel" : "Add account"}
          </Button>
        ) : null
      }
    >
      {!cliReady ? (
        <SettingsRow
          title="Bitwarden CLI"
          description={`T3 uses the official Bitwarden CLI (bw) on ${props.environmentLabel}.`}
          status={<Badge variant="warning">CLI needed</Badge>}
        >
          <div className="grid gap-3 pt-1 pb-3">
            <CliSetup
              state={state}
              environmentLabel={props.environmentLabel}
              busy={props.busy}
              onRefresh={props.onRefresh}
              onConfigure={props.onConfigure}
              onInstall={props.onInstallCli}
            />
          </div>
        </SettingsRow>
      ) : null}

      {cliReady && (adding || state.accounts.length === 0) ? (
        <AddAccountRow
          environmentLabel={props.environmentLabel}
          busy={props.busy}
          showCancel={state.accounts.length > 0}
          onCancel={() => setAdding(false)}
          onAdd={async (input) => {
            const outcome = await props.onAddAccount(input);
            if (outcome.ok) setAdding(false);
            return outcome;
          }}
        />
      ) : null}

      {cliReady
        ? state.accounts.map((account) => (
            <AccountBlock
              key={account.id}
              account={account}
              projects={props.projects}
              environmentLabel={props.environmentLabel}
              transportProblem={props.transportProblem}
              busy={props.busy}
              onRefresh={props.onRefresh}
              onUpdateAccount={props.onUpdateAccount}
              onRemoveAccount={props.onRemoveAccount}
              onUnlock={props.onUnlock}
              onLock={props.onLock}
              onLogout={props.onLogout}
              onSync={props.onSync}
              onSetCollections={props.onSetCollections}
              onUpdateCollection={props.onUpdateCollection}
            />
          ))
        : null}

      {state.cliStatus !== "cli_missing" ? (
        <CliRow
          state={state}
          environmentLabel={props.environmentLabel}
          busy={props.busy}
          onRefresh={props.onRefresh}
          onConfigure={props.onConfigure}
          onInstall={props.onInstallCli}
        />
      ) : null}
    </SettingsSection>
  );
}

function selectedServerUrl(choice: BitwardenServerChoice, selfHostedUrl: string) {
  return choice === "self-hosted"
    ? selfHostedUrl.trim()
    : (BITWARDEN_SERVERS.find((entry) => entry.id === choice)?.url ?? null);
}

function AddAccountRow({
  environmentLabel,
  busy,
  showCancel,
  onCancel,
  onAdd,
}: {
  readonly environmentLabel: string;
  readonly busy: string | null;
  readonly showCancel: boolean;
  readonly onCancel: () => void;
  readonly onAdd: (input: {
    readonly label?: string | null;
    readonly serverUrl?: string | null;
  }) => Promise<Outcome>;
}) {
  const [label, setLabel] = useState("");
  const [server, setServer] = useState<BitwardenServerChoice>("us");
  const [selfHostedUrl, setSelfHostedUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pending = busy === "add-account";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const serverUrl = selectedServerUrl(server, selfHostedUrl);
    if (server === "self-hosted" && !serverUrl) {
      setError("Enter a server URL that starts with https://.");
      return;
    }
    const outcome = await onAdd({
      label: label.trim() === "" ? null : label.trim(),
      serverUrl,
    });
    setError(outcome.ok ? null : outcome.message);
  };

  return (
    <SettingsRow
      title={showCancel ? "Add Bitwarden account" : "Connect Bitwarden"}
      description={`Each account uses its own isolated bw login on ${environmentLabel}, so you can connect multiple organizations at once.`}
    >
      <form className="grid gap-3 pt-1 pb-3" onSubmit={(event) => void submit(event)}>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="add-bw-label">Account name (optional)</Label>
            <Input
              id="add-bw-label"
              size="sm"
              autoComplete="off"
              placeholder="e.g. Work, Client A, Personal"
              value={label}
              disabled={pending}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="add-bw-server">Server</Label>
            <Select
              value={server}
              disabled={pending}
              onValueChange={(value) => {
                const choice = BITWARDEN_SERVERS.find((entry) => entry.id === value)?.id;
                if (choice !== undefined) setServer(choice);
              }}
            >
              <SelectTrigger id="add-bw-server" size="sm">
                <SelectValue>
                  {BITWARDEN_SERVERS.find((entry) => entry.id === server)?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {BITWARDEN_SERVERS.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>
        {server === "self-hosted" ? (
          <div className="grid gap-1.5">
            <Label htmlFor="add-bw-server-url">Server URL</Label>
            <Input
              id="add-bw-server-url"
              size="sm"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://vault.example.com"
              value={selfHostedUrl}
              disabled={pending}
              onChange={(event) => setSelfHostedUrl(event.target.value)}
            />
          </div>
        ) : null}
        <FormError message={error} />
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={busy !== null}>
            {pending ? <Spinner /> : <PlusIcon />} Add account
          </Button>
          {showCancel ? (
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
        </div>
      </form>
    </SettingsRow>
  );
}

function AccountBlock({
  account,
  projects,
  environmentLabel,
  transportProblem,
  busy,
  onRefresh,
  onUpdateAccount,
  onRemoveAccount,
  onUnlock,
  onLock,
  onLogout,
  onSync,
  onSetCollections,
  onUpdateCollection,
}: {
  readonly account: ForkSecretsAccountState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly environmentLabel: string;
  readonly transportProblem: UnlockTransportProblem | null;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onUpdateAccount: BitwardenAccountsSectionProps["onUpdateAccount"];
  readonly onRemoveAccount: BitwardenAccountsSectionProps["onRemoveAccount"];
  readonly onUnlock: BitwardenAccountsSectionProps["onUnlock"];
  readonly onLock: BitwardenAccountsSectionProps["onLock"];
  readonly onLogout: BitwardenAccountsSectionProps["onLogout"];
  readonly onSync: BitwardenAccountsSectionProps["onSync"];
  readonly onSetCollections: BitwardenAccountsSectionProps["onSetCollections"];
  readonly onUpdateCollection: BitwardenAccountsSectionProps["onUpdateCollection"];
}) {
  const nowMinute = useNowMinute();
  const [renaming, setRenaming] = useState(false);
  const [labelDraft, setLabelDraft] = useState(account.label ?? "");
  const [keepError, setKeepError] = useState<string | null>(null);
  const connected = account.status === "ready" || account.status === "locked";
  const displayName = forkSecretAccountDisplayName(account);
  const subtitleParts = [
    account.label && account.email ? account.email : null,
    connected ? `on ${serverHost(account.serverUrl)}` : `Server: ${serverHost(account.serverUrl)}`,
    account.lastSyncedAt
      ? `· synced ${formatRelativeTimeLabel(account.lastSyncedAt, mSource, Date.parse(`${nowMinute}:00.000Z`))}`
      : null,
  ].filter(Boolean);

  const commitRename = async (event: FormEvent) => {
    event.preventDefault();
    const outcome = await onUpdateAccount({
      accountId: account.id,
      label: labelDraft.trim() === "" ? null : labelDraft.trim(),
    });
    if (outcome.ok) setRenaming(false);
  };

  return (
    <div className="border-t border-border/60 first:border-t-0">
      <SettingsRow
        title={displayName}
        description={subtitleParts.join(" ")}
        status={accountStatusBadge(account.status)}
        control={
          <div className="flex items-center gap-1.5">
            {account.status === "ready" ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void onSync(account.id)}
                >
                  {busy === `sync:${account.id}` ? <Spinner /> : <RefreshCwIcon />} Sync
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void onLock(account.id)}
                >
                  <LockIcon /> Lock
                </Button>
              </>
            ) : null}
            <AccountActionsMenu
              account={account}
              busy={busy}
              onRename={() => {
                setLabelDraft(account.label ?? "");
                setRenaming((open) => !open);
              }}
              onLogout={() => void onLogout(account)}
              onRemove={() => void onRemoveAccount(account)}
            />
          </div>
        }
      >
        <div className="grid gap-3 pt-1 pb-3">
          {renaming ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => void commitRename(event)}
            >
              <Input
                size="sm"
                aria-label="Account nickname"
                placeholder="Account nickname (optional)"
                value={labelDraft}
                onChange={(event) => setLabelDraft(event.target.value)}
              />
              <Button type="submit" size="xs" disabled={busy !== null}>
                Save
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setRenaming(false)}>
                Cancel
              </Button>
            </form>
          ) : null}

          {transportProblem &&
          (account.status === "locked" || account.status === "unauthenticated") ? (
            <TransportNotice problem={transportProblem} environmentLabel={environmentLabel} />
          ) : null}

          {account.status === "unauthenticated" ? (
            <AccountSignInForm
              account={account}
              environmentLabel={environmentLabel}
              busy={busy}
              onRefresh={onRefresh}
              onUpdateAccount={onUpdateAccount}
            />
          ) : null}

          {account.status === "locked" ? (
            <AccountUnlockForm
              account={account}
              transportProblem={transportProblem}
              busy={busy}
              onUnlock={(password) => onUnlock(account.id, password)}
            />
          ) : null}

          {connected ? (
            <div className="flex items-center justify-between gap-3 px-3">
              <div className="min-w-0 text-xs">
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">Stay unlocked across restarts</span>
                  {" · "}keeps the session key in T3's data folder so scheduled tasks keep working
                </p>
                {keepError ? <p className="text-destructive">{keepError}</p> : null}
              </div>
              <Switch
                checked={account.keepUnlocked}
                disabled={busy !== null}
                aria-label={`Stay unlocked across restarts for ${displayName}`}
                onCheckedChange={(keepUnlocked) =>
                  void onUpdateAccount({ accountId: account.id, keepUnlocked }).then((outcome) =>
                    setKeepError(outcome.ok ? null : outcome.message),
                  )
                }
              />
            </div>
          ) : null}

          {connected ? (
            <AccountCollectionsPanel
              account={account}
              projects={projects}
              busy={busy}
              onSaveCollections={(collectionIds) => onSetCollections(account.id, collectionIds)}
              onUpdateCollection={(collectionId, update) =>
                onUpdateCollection(account.id, collectionId, update)
              }
            />
          ) : null}
        </div>
      </SettingsRow>
    </div>
  );
}

function AccountActionsMenu({
  account,
  busy,
  onRename,
  onLogout,
  onRemove,
}: {
  readonly account: ForkSecretsAccountState;
  readonly busy: string | null;
  readonly onRename: () => void;
  readonly onLogout: () => void;
  readonly onRemove: () => void;
}) {
  const pending = busy === `logout:${account.id}` || busy === `remove:${account.id}`;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost-muted" disabled={busy !== null} />}
        aria-label={`Actions for ${forkSecretAccountDisplayName(account)}`}
      >
        {pending ? <Spinner /> : <EllipsisIcon />}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onRename}>
          <PencilIcon /> Rename account
        </MenuItem>
        {account.status !== "unauthenticated" ? (
          <MenuItem onClick={onLogout}>
            <LogOutIcon /> Log out
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <MenuItem variant="destructive" onClick={onRemove}>
          <Trash2Icon /> Remove account
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function AccountSignInForm({
  account,
  environmentLabel,
  busy,
  onRefresh,
  onUpdateAccount,
}: {
  readonly account: ForkSecretsAccountState;
  readonly environmentLabel: string;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onUpdateAccount: BitwardenAccountsSectionProps["onUpdateAccount"];
}) {
  const [server, setServer] = useState<BitwardenServerChoice>(() =>
    bitwardenServerChoice(account.serverUrl),
  );
  const [selfHostedUrl, setSelfHostedUrl] = useState(
    server === "self-hosted" ? (account.serverUrl ?? "") : "",
  );
  const [error, setError] = useState<string | null>(null);

  const applyServer = async (choice: BitwardenServerChoice, url: string) => {
    const serverUrl = selectedServerUrl(choice, url);
    if (serverUrl === "") return;
    const outcome = await onUpdateAccount({ accountId: account.id, serverUrl });
    setError(outcome.ok ? null : outcome.message);
  };

  return (
    <div className="grid gap-3">
      <fieldset disabled={busy !== null} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={`secrets-server-${account.id}`}>Server</Label>
          <Select
            value={server}
            onValueChange={(value) => {
              const choice = BITWARDEN_SERVERS.find((entry) => entry.id === value)?.id;
              if (choice === undefined) return;
              setServer(choice);
              if (choice !== "self-hosted") void applyServer(choice, "");
            }}
          >
            <SelectTrigger id={`secrets-server-${account.id}`} size="sm">
              <SelectValue>
                {BITWARDEN_SERVERS.find((entry) => entry.id === server)?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {BITWARDEN_SERVERS.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        {server === "self-hosted" ? (
          <div className="grid gap-1.5">
            <Label htmlFor={`secrets-server-url-${account.id}`}>Server URL</Label>
            <Input
              id={`secrets-server-url-${account.id}`}
              size="sm"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://vault.example.com"
              value={selfHostedUrl}
              onChange={(event) => setSelfHostedUrl(event.target.value)}
              onBlur={() => void applyServer("self-hosted", selfHostedUrl)}
            />
          </div>
        ) : null}
      </fieldset>
      <FormError message={error} />
      {account.loginCommand ? (
        <div className="grid gap-2">
          <p className="max-w-md text-xs text-muted-foreground">
            Run this once in a terminal on {environmentLabel} and sign in for this account. It keeps
            this login isolated from your personal bw and other T3 accounts. Then check again and
            unlock here.
          </p>
          <CopyableCommand command={account.loginCommand} />
          <div>
            <RetryButton onClick={onRefresh} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AccountUnlockForm({
  account,
  transportProblem,
  busy,
  onUnlock,
}: {
  readonly account: ForkSecretsAccountState;
  readonly transportProblem: UnlockTransportProblem | null;
  readonly busy: string | null;
  readonly onUnlock: (password: string) => Promise<Outcome>;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const blocked = transportProblem !== null;
  const pending = busy === `unlock:${account.id}`;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked || pending || !password) return;
    const outcome = await onUnlock(password);
    setPassword("");
    setError(outcome.ok ? null : outcome.message);
  };
  return (
    <form className="grid gap-1.5" onSubmit={(event) => void submit(event)}>
      <Label htmlFor={`secrets-unlock-${account.id}`}>Master password</Label>
      <div className="flex gap-2">
        <SecretInput
          id={`secrets-unlock-${account.id}`}
          size="sm"
          value={password}
          placeholder="Unlock to let agents use this account's secrets"
          disabled={blocked || pending}
          onChange={(event) => setPassword(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={blocked || pending || !password}>
          {pending ? <Spinner /> : <LockOpenIcon />} Unlock
        </Button>
      </div>
      <FormError message={error} />
    </form>
  );
}

function AccountCollectionsPanel({
  account,
  projects,
  busy,
  onSaveCollections,
  onUpdateCollection,
}: {
  readonly account: ForkSecretsAccountState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly busy: string | null;
  readonly onSaveCollections: (collectionIds: ReadonlyArray<string>) => Promise<Outcome>;
  readonly onUpdateCollection: (
    collectionId: string,
    update:
      | { readonly grant: ForkSecretGrant }
      | { readonly projectToggle: ForkSecretsCollectionProjectToggle },
  ) => Promise<Outcome>;
}) {
  const savedIds = account.selectedCollections.map((collection) => collection.id);
  const savedById = new Map(
    account.selectedCollections.map((collection) => [collection.id, collection]),
  );
  const [draft, setDraft] = useState<ReadonlyArray<string> | null>(null);
  // null follows the default: open until something is synced.
  const [pickerOpen, setPickerOpen] = useState<boolean | null>(null);
  const [pickerFilter, setPickerFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const selected = new Set(draft ?? savedIds);
  const changed =
    draft !== null &&
    (draft.length !== savedIds.length || draft.some((id) => !savedIds.includes(id)));
  const pending = busy === `collections:${account.id}`;
  const titleFor = (projectId: ProjectId) =>
    projects.find((project) => project.id === projectId)?.title ?? null;

  if (account.status !== "ready") {
    return (
      <div className="grid gap-1 rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
        <p className="text-xs font-medium text-foreground">Synced collections & folders</p>
        <p className="text-xs text-muted-foreground">
          {account.selectedCollections.length === 0
            ? "Unlock this account to choose collections or personal vault folders and associate them with projects."
            : `${account.selectedCollections
                .map((collection) => {
                  const g = forkSecretCollectionGrant(collection);
                  const proj = grantSummary(g, titleFor);
                  return `${forkSecretCollectionLabel(collection)} (${proj})`;
                })
                .join(", ")}. Unlock to change synced collections & folders.`}
        </p>
      </div>
    );
  }

  const save = async () => {
    const outcome = await onSaveCollections([...selected]);
    if (outcome.ok) setDraft(null);
    setError(outcome.ok ? null : outcome.message);
  };
  const toggle = (collectionId: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(collectionId);
    else next.delete(collectionId);
    setDraft([...next]);
  };
  const reportOutcome = (outcome: Outcome) => setError(outcome.ok ? null : outcome.message);

  // Synced rows and unsaved picks stay in view; everything else waits in the picker.
  const isPinned = (collectionId: string) =>
    savedById.has(collectionId) || selected.has(collectionId);
  const pinned = account.availableCollections.filter((collection) => isPinned(collection.id));
  const others = account.availableCollections.filter((collection) => !isPinned(collection.id));
  const open = pickerOpen ?? savedIds.length === 0;
  const needle = pickerFilter.trim().toLowerCase();
  const shownOthers =
    needle === ""
      ? others
      : others.filter((collection) =>
          forkSecretCollectionLabel(collection).toLowerCase().includes(needle),
        );

  return (
    <div className="grid gap-2 rounded-lg border border-border/50 bg-muted/20 px-3 py-2.5">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-foreground">
          Synced collections & folders
          {account.availableCollections.length > 0 ? (
            <span className="ms-1.5 font-normal text-muted-foreground">
              {savedIds.length} of {account.availableCollections.length}
            </span>
          ) : null}
        </p>
        {changed ? (
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setDraft(null);
                setError(null);
              }}
            >
              Discard
            </Button>
            <Button size="xs" disabled={pending} onClick={() => void save()}>
              {pending ? <Spinner /> : null} Save and sync
            </Button>
          </div>
        ) : null}
      </div>
      {account.availableCollections.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          This account has no organization collections or personal vault folders. Create a folder or
          join a collection in Bitwarden, then sync.
        </p>
      ) : (
        <>
          {savedIds.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Check the collections or personal vault folders agents may use, then save. Each synced
              one can be granted to T3 projects.
            </p>
          ) : null}
          {pinned.length > 0 ? (
            <div className="grid gap-1.5">
              {pinned.map((collection) => {
                const label = forkSecretCollectionLabel(collection);
                const synced = savedById.get(collection.id);
                const checked = selected.has(collection.id);
                return (
                  <CollectionCheckboxRow
                    key={collection.id}
                    id={`secrets-col-${account.id}-${collection.id}`}
                    label={label}
                    checked={checked}
                    disabled={pending}
                    onCheckedChange={(on) => toggle(collection.id, on)}
                  >
                    {synced && checked ? (
                      <ProjectGrantMenu
                        label={`Projects for ${label}`}
                        grant={forkSecretCollectionGrant(synced)}
                        projects={projects}
                        pending={busy === `collection-grant:${account.id}:${collection.id}`}
                        onChange={(nextGrant) =>
                          void onUpdateCollection(collection.id, { grant: nextGrant }).then(
                            reportOutcome,
                          )
                        }
                        onToggleProject={(projectId, granted, allProjectIds) =>
                          void onUpdateCollection(collection.id, {
                            projectToggle: { projectId, granted, allProjectIds },
                          }).then(reportOutcome)
                        }
                      />
                    ) : (
                      <span className="text-2xs text-muted-foreground">
                        {synced ? "Save & sync to stop syncing" : "Save & sync to assign projects"}
                      </span>
                    )}
                  </CollectionCheckboxRow>
                );
              })}
            </div>
          ) : null}
          {others.length > 0 ? (
            <div className="grid gap-2">
              <DisclosureToggle open={open} onToggle={() => setPickerOpen(!open)}>
                {savedIds.length === 0
                  ? "Choose collections or folders"
                  : "Add collections or folders"}
                <span className="font-normal text-muted-foreground">{others.length} available</span>
              </DisclosureToggle>
              {open ? (
                <>
                  {others.length > ITEM_FILTER_THRESHOLD ? (
                    <Input
                      size="sm"
                      aria-label={`Filter collections and folders for ${forkSecretAccountDisplayName(account)}`}
                      placeholder="Filter collections and folders"
                      value={pickerFilter}
                      onChange={(event) => setPickerFilter(event.target.value)}
                    />
                  ) : null}
                  <div className="grid max-h-60 gap-1.5 overflow-y-auto px-0.5">
                    {shownOthers.map((collection) => (
                      <CollectionCheckboxRow
                        key={collection.id}
                        id={`secrets-col-${account.id}-${collection.id}`}
                        label={forkSecretCollectionLabel(collection)}
                        checked={false}
                        disabled={pending}
                        onCheckedChange={(on) => toggle(collection.id, on)}
                      />
                    ))}
                    {shownOthers.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        Nothing matches “{pickerFilter}”.
                      </p>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      <FormError message={error} />
    </div>
  );
}

function CollectionCheckboxRow({
  id,
  label,
  checked,
  disabled,
  onCheckedChange,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Checkbox
          id={id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(on) => onCheckedChange(on === true)}
        />
        <Label htmlFor={id}>{label}</Label>
      </div>
      {children}
    </div>
  );
}

function TransportNotice({
  problem,
  environmentLabel,
}: {
  readonly problem: UnlockTransportProblem;
  readonly environmentLabel: string;
}) {
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>Use a private connection for your master password</AlertTitle>
      <AlertDescription>
        {problem === "relay"
          ? `You're reaching ${environmentLabel} through T3 Connect, where Cloudflare can read the traffic. Connect over Tailscale or from this machine to unlock.`
          : `This connection to ${environmentLabel} isn't encrypted. Connect over Tailscale, HTTPS, or from this machine to unlock.`}
      </AlertDescription>
    </Alert>
  );
}

function CliSetup({
  state,
  environmentLabel,
  busy,
  onRefresh,
  onConfigure,
  onInstall,
}: {
  readonly state: ForkSecretsState;
  readonly environmentLabel: string;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onConfigure: (input: ForkSecretsConfigureInput) => Promise<Outcome>;
  readonly onInstall: () => Promise<Outcome>;
}) {
  const { cli } = state;
  const [path, setPath] = useState(cli.configuredPath ?? "");
  const [error, setError] = useState<string | null>(null);
  const unusable = state.cliStatus === "cli_unusable";
  const canInstall = cli.installVersion !== null && !cli.managed;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const outcome = await onConfigure({ cliPath: path.trim() === "" ? null : path.trim() });
    setError(outcome.ok ? null : outcome.message);
  };
  const install = async () => {
    const outcome = await onInstall();
    setError(outcome.ok ? null : outcome.message);
  };
  return (
    <div className="grid gap-3">
      {unusable ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>This Bitwarden CLI can't keep a separate login</AlertTitle>
          <AlertDescription>
            {cli.path} keeps its data in a bw-data folder beside it, which would mix T3's login with
            yours. {canInstall ? "Install T3's own copy, " : "Install bw another way, "}or choose a
            different executable.
          </AlertDescription>
        </Alert>
      ) : null}
      {canInstall ? (
        <div className="grid justify-items-start gap-2">
          <Button size="sm" disabled={busy !== null} onClick={() => void install()}>
            {busy === "install" ? <Spinner /> : <DownloadIcon />} Install Bitwarden CLI
          </Button>
          <p className="max-w-md text-xs text-muted-foreground">
            Downloads the official bw {cli.installVersion} from Bitwarden's GitHub releases onto{" "}
            {environmentLabel}, checks it against a pinned SHA-256, and keeps it in T3's data
            folder.
          </p>
        </div>
      ) : null}
      {state.cliStatus !== "cli_missing" || state.sandbox.docker ? null : (
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">
            {canInstall
              ? "Or install it yourself, then check again:"
              : `Install the Bitwarden CLI on ${environmentLabel}, then check again:`}
          </p>
          <CopyableCommand command="brew install bitwarden-cli" />
          <CopyableCommand command="npm install -g @bitwarden/cli" />
        </div>
      )}
      <form className="grid gap-1.5" onSubmit={(event) => void save(event)}>
        <Label htmlFor="secrets-cli-path">Or use a bw executable at</Label>
        <div className="flex gap-2">
          <Input
            id="secrets-cli-path"
            size="sm"
            autoComplete="off"
            spellCheck={false}
            placeholder="/usr/local/bin/bw"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy !== null}>
            Use path
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>
            <RefreshCwIcon /> Check again
          </Button>
        </div>
        <FormError message={error} />
      </form>
    </div>
  );
}

function CliRow({
  state,
  environmentLabel,
  busy,
  onRefresh,
  onConfigure,
  onInstall,
}: {
  readonly state: ForkSecretsState;
  readonly environmentLabel: string;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onConfigure: (input: ForkSecretsConfigureInput) => Promise<Outcome>;
  readonly onInstall: () => Promise<Outcome>;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { cli } = state;
  if (cli.path === null || state.cliStatus === "cli_unusable") return null;
  const outdated = cli.managed && cli.installVersion !== null && cli.version !== cli.installVersion;
  const origin = cli.managed
    ? " (installed by T3)"
    : cli.configuredPath
      ? ""
      : " (found automatically)";
  return (
    <SettingsRow
      title="Bitwarden CLI"
      description={`bw ${cli.version ?? ""} at ${cli.path}${origin}`}
      status={error ? <span className="text-destructive">{error}</span> : null}
      control={
        <div className="flex items-center gap-1.5">
          {outdated ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy !== null}
              onClick={() =>
                void onInstall().then((outcome) => setError(outcome.ok ? null : outcome.message))
              }
            >
              {busy === "install" ? <Spinner /> : <DownloadIcon />} Update to {cli.installVersion}
            </Button>
          ) : null}
          <Button size="xs" variant="ghost-muted" onClick={() => setEditing((open) => !open)}>
            {editing ? "Done" : "Change"}
          </Button>
        </div>
      }
    >
      {editing ? (
        <div className="pb-3">
          <CliSetup
            state={state}
            environmentLabel={environmentLabel}
            busy={busy}
            onRefresh={onRefresh}
            onConfigure={onConfigure}
            onInstall={onInstall}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

type GrantUpdate = (input: {
  readonly accountId: string;
  readonly itemId: string;
  readonly alias?: string;
  readonly grant?: ForkSecretItem["grant"];
}) => Promise<Outcome>;

const sameGrant = (left: ForkSecretItem["grant"], right: ForkSecretItem["grant"]) =>
  left === "all" || right === "all"
    ? left === right
    : left.length === right.length && left.every((id) => right.includes(id));

const isGranted = (grant: ForkSecretGrant) => grant === "all" || grant.length > 0;

interface ScopedSecretItem {
  readonly key: string;
  readonly account: ForkSecretsAccountState;
  readonly item: ForkSecretItem;
}

function SecretsSection({
  state,
  projects,
  onUpdate,
}: {
  readonly state: ForkSecretsState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly onUpdate: GrantUpdate;
}) {
  const searchableSetting = useSearchableSetting();
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const filtering = filter.trim() !== "";
  const allProjectIds = projects.map((project) => project.id);
  const allScoped: ReadonlyArray<ScopedSecretItem> = state.accounts.flatMap((account) =>
    account.items.map((item) => ({ key: `${account.id}:${item.itemId}`, account, item })),
  );
  const groups = groupSecretsByAccountCollection(state.accounts, filter);
  const collisions = findProjectAliasCollisions(state.accounts, allProjectIds);
  const multiAccount = state.accounts.length > 1;
  const isOpen = (groupId: string) => filtering || expanded.has(groupId);
  const shown = groups.flatMap((group) =>
    isOpen(group.id)
      ? group.items.map((item) => ({
          key: `${group.account.id}:${item.itemId}`,
          account: group.account,
          item,
        }))
      : [],
  );
  const selectedItems = allScoped.filter((entry) => selected.has(entry.key));
  const grantedCount = allScoped.filter((entry) =>
    isGranted(effectiveItemGrant(entry.item, entry.account.selectedCollections)),
  ).length;

  const select = (entries: ReadonlyArray<ScopedSecretItem>, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      for (const entry of entries) {
        if (on) next.add(entry.key);
        else next.delete(entry.key);
      }
      return next;
    });

  const applyToSelected = async (
    grantFor: (grant: ForkSecretItem["grant"]) => ForkSecretItem["grant"],
  ) => {
    setBulkPending(true);
    let failed = 0;
    let lastMessage: string | null = null;
    for (const entry of selectedItems) {
      const grant = grantFor(entry.item.grant);
      if (sameGrant(grant, entry.item.grant)) continue;
      const outcome = await onUpdate({
        accountId: entry.account.id,
        itemId: entry.item.itemId,
        grant,
      });
      if (!outcome.ok) {
        failed += 1;
        lastMessage = outcome.message;
      }
    }
    setBulkPending(false);
    setBulkError(
      failed === 0
        ? null
        : `${failed} of ${selectedItems.length} weren't updated.${lastMessage ? ` ${lastMessage}` : ""}`,
    );
    if (failed === 0) setSelected(new Set());
  };

  return (
    <SettingsSection
      {...searchableSetting("fork-secrets-access")}
      title="Secrets"
      headerAction={
        allScoped.length > ITEM_FILTER_THRESHOLD ? (
          <div className="w-48">
            <Input
              size="sm"
              aria-label="Filter secrets"
              placeholder="Filter secrets"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
        ) : null
      }
    >
      {allScoped.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRoundIcon />
            </EmptyMedia>
            <EmptyTitle>No secrets in these collections or folders</EmptyTitle>
            <EmptyDescription>
              Add logins, secure notes, or SSH keys to the synced collections or folders in
              Bitwarden, then sync.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 sm:px-4">
            <SelectionCheckbox
              label="Select all shown secrets"
              entries={shown}
              selected={selected}
              disabled={bulkPending}
              onChange={select}
            />
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {selectedItems.length > 0
                ? `${selectedItems.length} selected`
                : grantedCount === 0
                  ? "Nothing is granted yet. Associate a collection or folder with a project above, or grant individual secrets below."
                  : `${grantedCount} of ${allScoped.length} granted. Agents use a secret by its alias, which is also its environment variable.`}
            </p>
            {selectedItems.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <BulkGrantMenu
                  count={selectedItems.length}
                  projects={projects}
                  pending={bulkPending}
                  onApply={(grantFor) => void applyToSelected(grantFor)}
                />
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={bulkPending}
                  onClick={() => {
                    setSelected(new Set());
                    setBulkError(null);
                  }}
                >
                  Clear
                </Button>
              </div>
            ) : null}
            {bulkError ? <p className="w-full text-xs text-destructive">{bulkError}</p> : null}
          </div>
          {groups.map((group) => {
            const open = isOpen(group.id);
            const colLabel = group.collection
              ? forkSecretCollectionLabel(group.collection)
              : "Not in a synced collection or folder";
            const label = multiAccount
              ? `${forkSecretAccountDisplayName(group.account)} · ${colLabel}`
              : colLabel;
            const groupEntries = group.items.map((item) => ({
              key: `${group.account.id}:${item.itemId}`,
              account: group.account,
              item,
            }));
            const granted = group.items.filter((item) =>
              isGranted(effectiveItemGrant(item, group.account.selectedCollections)),
            ).length;
            return (
              <div key={group.id} className="border-t border-border/60">
                <div className="flex items-center gap-3 px-3 py-2 sm:px-4">
                  <SelectionCheckbox
                    label={`Select all secrets in ${label}`}
                    entries={groupEntries}
                    selected={selected}
                    disabled={bulkPending}
                    onChange={select}
                  />
                  <button
                    type="button"
                    aria-expanded={open}
                    disabled={filtering}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-sm font-medium disabled:cursor-default"
                    onClick={() =>
                      setExpanded((current) => {
                        const next = new Set(current);
                        if (next.has(group.id)) next.delete(group.id);
                        else next.add(group.id);
                        return next;
                      })
                    }
                  >
                    <ChevronRightIcon
                      aria-hidden
                      className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
                    />
                    <span className="truncate">{label}</span>
                    <span className="shrink-0 text-xs font-normal text-muted-foreground">
                      {group.items.length} · {granted} granted
                    </span>
                  </button>
                </div>
                {open
                  ? groupEntries.map((entry) => (
                      <SecretRow
                        key={entry.key}
                        account={entry.account}
                        item={entry.item}
                        projects={projects}
                        collidingProjectIds={collisions.get(entry.key) ?? []}
                        selected={selected.has(entry.key)}
                        onSelect={(on) => select([entry], on)}
                        onUpdate={onUpdate}
                      />
                    ))
                  : null}
              </div>
            );
          })}
          {groups.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted-foreground">No secrets match “{filter}”.</p>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

/** Checked when every item is selected, mixed when some are. */
function SelectionCheckbox({
  label,
  entries,
  selected,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly entries: ReadonlyArray<ScopedSecretItem>;
  readonly selected: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly onChange: (entries: ReadonlyArray<ScopedSecretItem>, on: boolean) => void;
}) {
  const count = entries.filter((entry) => selected.has(entry.key)).length;
  const all = entries.length > 0 && count === entries.length;
  return (
    <Checkbox
      aria-label={label}
      checked={all}
      indeterminate={count > 0 && !all}
      disabled={disabled || entries.length === 0}
      onCheckedChange={() => onChange(entries, !all)}
    />
  );
}

function filterProjects(
  projects: ReadonlyArray<ProjectOption>,
  needle: string,
): ReadonlyArray<ProjectOption> {
  if (needle.length === 0) return projects;
  return projects.filter(
    (project) =>
      project.title.toLowerCase().includes(needle) ||
      project.workspaceRoot.toLowerCase().includes(needle),
  );
}

function BulkGrantMenu({
  count,
  projects,
  pending,
  onApply,
}: {
  readonly count: number;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly pending: boolean;
  readonly onApply: (grantFor: (grant: ForkSecretItem["grant"]) => ForkSecretItem["grant"]) => void;
}) {
  const [chosen, setChosen] = useState<ReadonlyArray<ProjectId>>([]);
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const visibleProjects = filterProjects(projects, needle);
  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <Menu
        onOpenChange={(open) => {
          if (!open) {
            setChosen([]);
            setFilter("");
          }
        }}
      >
        <MenuTrigger render={<Button size="xs" variant="outline" disabled={pending} />}>
          {pending ? <Spinner /> : <UsersIcon />}
          Grant {count}
        </MenuTrigger>
        <MenuPopup align="end">
          {projects.length > 0 ? (
            <MenuSearchInput
              autoFocus
              render={<MenuPrimitive.Input />}
              aria-label="Filter projects"
              placeholder="Filter projects…"
              value={filter}
              onChange={(event) => setFilter(event.currentTarget.value)}
            />
          ) : null}
          <MenuPrimitive.List>
            <MenuGroup>
              <MenuGroupLabel>Add direct grants to projects</MenuGroupLabel>
              {projects.length === 0 ? (
                <MenuItem disabled>No projects on this environment</MenuItem>
              ) : visibleProjects.length === 0 ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">No projects match.</p>
              ) : (
                <div className="max-h-64 overflow-y-auto">
                  <TooltipProvider delay={0} closeDelay={0}>
                    {visibleProjects.map((project) => (
                      <InstantPathTooltip
                        key={project.id}
                        path={project.workspaceRoot}
                        render={
                          <MenuCheckboxItem
                            checked={chosen.includes(project.id)}
                            closeOnClick={false}
                            onCheckedChange={(on) =>
                              setChosen((current) =>
                                on
                                  ? [...current, project.id]
                                  : current.filter((id) => id !== project.id),
                              )
                            }
                          />
                        }
                      >
                        {project.title}
                      </InstantPathTooltip>
                    ))}
                  </TooltipProvider>
                </div>
              )}
            </MenuGroup>
            <MenuSeparator />
            <MenuItem
              disabled={chosen.length === 0}
              onClick={() => onApply((grant) => addProjectsToGrant(grant, chosen))}
            >
              Add to {chosen.length === 1 ? "1 project" : `${chosen.length} projects`}
            </MenuItem>
            <MenuItem onClick={() => onApply(() => "all")}>Grant to all projects</MenuItem>
            <MenuItem onClick={() => onApply(() => [])}>Clear direct project grants</MenuItem>
          </MenuPrimitive.List>
        </MenuPopup>
      </Menu>
    </MenuPrimitive.FilterProvider>
  );
}

const KIND_LABELS = { login: "Login", note: "Secure note", ssh_key: "SSH key" } as const;

function KindIcon({ kind }: { readonly kind: ForkSecretItem["kind"] }) {
  const Icon = kind === "login" ? KeyRoundIcon : kind === "note" ? StickyNoteIcon : TerminalIcon;
  return (
    <Icon aria-label={KIND_LABELS[kind]} className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

function SecretRow({
  account,
  item,
  projects,
  collidingProjectIds,
  selected,
  onSelect,
  onUpdate,
}: {
  readonly account: ForkSecretsAccountState;
  readonly item: ForkSecretItem;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly collidingProjectIds: ReadonlyArray<ProjectId>;
  readonly selected: boolean;
  readonly onSelect: (selected: boolean) => void;
  readonly onUpdate: GrantUpdate;
}) {
  const [aliasDraft, setAliasDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const alias = aliasDraft ?? item.alias;
  const problem = aliasDraft === null ? null : aliasProblem(aliasDraft, account.items, item.itemId);
  const inherited = inheritedCollectionGrant(item, account.selectedCollections);
  const effective = effectiveItemGrant(item, account.selectedCollections);

  const update = async (input: {
    readonly alias?: string;
    readonly grant?: ForkSecretItem["grant"];
  }) => {
    setPending(true);
    const outcome = await onUpdate({ accountId: account.id, itemId: item.itemId, ...input });
    setPending(false);
    setError(outcome.ok ? null : outcome.message);
    return outcome;
  };

  const commitAlias = async () => {
    if (aliasDraft === null) return;
    if (aliasDraft === item.alias) {
      setAliasDraft(null);
      return;
    }
    if (problem !== null) return;
    const outcome = await update({ alias: aliasDraft });
    if (outcome.ok) setAliasDraft(null);
  };

  const titleFor = (projectId: ProjectId) =>
    projects.find((project) => project.id === projectId)?.title ?? null;
  const removed = item.grant === "all" ? [] : item.grant.filter((id) => titleFor(id) === null);
  const collisionMessage =
    collidingProjectIds.length === 0
      ? null
      : `Duplicate alias in ${collidingProjectIds.map((id) => titleFor(id) ?? "a project").join(", ")}. Rename one so agents know which account to use.`;

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <Checkbox
            aria-label={`Select ${item.name}`}
            checked={selected}
            onCheckedChange={(on) => onSelect(on === true)}
          />
          <KindIcon kind={item.kind} />
          <span className="truncate">{item.name}</span>
        </span>
      }
      description={[
        KIND_LABELS[item.kind],
        item.username ? `user ${item.username}` : null,
        isGranted(inherited) ? "inherited from collection" : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      status={
        problem || error ? (
          <span className="text-destructive">{problem ?? error}</span>
        ) : collisionMessage ? (
          <span className="text-warning-foreground">{collisionMessage}</span>
        ) : null
      }
      control={
        <div className="flex w-full items-center gap-2 @min-[32rem]/settings-row:w-auto">
          <div className="w-44 min-w-0 flex-1 @min-[32rem]/settings-row:flex-none">
            <Input
              size="sm"
              aria-label={`Alias for ${item.name}`}
              aria-invalid={problem !== null || collidingProjectIds.length > 0}
              autoComplete="off"
              spellCheck={false}
              value={alias}
              disabled={pending}
              onChange={(event) => setAliasDraft(event.target.value.toUpperCase())}
              onBlur={() => void commitAlias()}
              onKeyDown={(event) => {
                if (event.key === "Enter") void commitAlias();
                if (event.key === "Escape") setAliasDraft(null);
              }}
            />
          </div>
          <ProjectGrantMenu
            label={`Projects that can use ${item.name}`}
            grant={item.grant}
            inherited={inherited}
            effective={effective}
            projects={projects}
            pending={pending}
            removedCount={removed.length}
            onChange={(grant) => void update({ grant })}
          />
        </div>
      }
    />
  );
}

function ProjectGrantMenu({
  label,
  grant,
  inherited,
  effective,
  projects,
  pending,
  removedCount = 0,
  onChange,
  onToggleProject,
}: {
  readonly label: string;
  readonly grant: ForkSecretGrant;
  readonly inherited?: ForkSecretGrant;
  readonly effective?: ForkSecretGrant;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly pending: boolean;
  readonly removedCount?: number;
  readonly onChange: (grant: ForkSecretGrant) => void;
  readonly onToggleProject?: (
    projectId: ProjectId,
    granted: boolean,
    allProjectIds: ReadonlyArray<ProjectId>,
  ) => void;
}) {
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const visibleProjects = filterProjects(projects, needle);
  const allProjectIds = projects.map((project) => project.id);
  const titleFor = (projectId: ProjectId) =>
    projects.find((project) => project.id === projectId)?.title ?? null;
  const shownGrant = effective ?? grant;
  const granted = isGranted(shownGrant);
  const summary = grantSummary(shownGrant, titleFor);
  const isInheritedFor = (projectId: ProjectId) =>
    inherited !== undefined && (inherited === "all" || inherited.includes(projectId));

  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <Menu onOpenChange={(open) => (open ? undefined : setFilter(""))}>
        <MenuTrigger
          render={
            <Button size="sm" variant={granted ? "outline" : "ghost-muted"} disabled={pending} />
          }
          aria-label={label}
        >
          {pending ? <Spinner /> : <UsersIcon />}
          {summary}
        </MenuTrigger>
        <MenuPopup align="end">
          {projects.length > 0 ? (
            <MenuSearchInput
              autoFocus
              render={<MenuPrimitive.Input />}
              aria-label="Filter projects"
              placeholder="Filter projects…"
              value={filter}
              onChange={(event) => setFilter(event.currentTarget.value)}
            />
          ) : null}
          <MenuPrimitive.List>
            {needle.length === 0 ? (
              <>
                <MenuGroup>
                  <MenuCheckboxItem
                    variant="switch"
                    checked={grant === "all" || inherited === "all"}
                    disabled={inherited === "all" && grant !== "all"}
                    closeOnClick={false}
                    onCheckedChange={(all) => onChange(all ? "all" : [])}
                  >
                    {inherited === "all"
                      ? grant === "all"
                        ? "All projects (direct + via collection)"
                        : "All projects (via collection)"
                      : "All projects"}
                  </MenuCheckboxItem>
                </MenuGroup>
                <MenuSeparator />
              </>
            ) : null}
            <MenuGroup>
              <MenuGroupLabel>Projects</MenuGroupLabel>
              {projects.length === 0 ? (
                <MenuItem disabled>No projects on this environment</MenuItem>
              ) : visibleProjects.length === 0 ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">No projects match.</p>
              ) : (
                <div className="max-h-72 overflow-y-auto">
                  <TooltipProvider delay={0} closeDelay={0}>
                    {visibleProjects.map((project) => {
                      const viaCollection = isInheritedFor(project.id);
                      const directChecked = grant === "all" || grant.includes(project.id);
                      const itemLabel = viaCollection
                        ? directChecked
                          ? `${project.title} (direct + via collection)`
                          : `${project.title} (via collection)`
                        : project.title;
                      return (
                        <InstantPathTooltip
                          key={project.id}
                          path={project.workspaceRoot}
                          render={
                            <MenuCheckboxItem
                              checked={directChecked || viaCollection}
                              disabled={viaCollection && !directChecked}
                              closeOnClick={false}
                              onCheckedChange={() => {
                                if (onToggleProject !== undefined) {
                                  onToggleProject(project.id, !directChecked, allProjectIds);
                                } else {
                                  onChange(toggleProjectGrant(grant, project.id, allProjectIds));
                                }
                              }}
                            />
                          }
                        >
                          {itemLabel}
                        </InstantPathTooltip>
                      );
                    })}
                  </TooltipProvider>
                </div>
              )}
            </MenuGroup>
            {needle.length === 0 && removedCount > 0 && grant !== "all" ? (
              <>
                <MenuSeparator />
                <MenuItem
                  onClick={() => onChange(grant.filter((id) => allProjectIds.includes(id)))}
                >
                  Remove {removedCount} deleted {removedCount === 1 ? "project" : "projects"}
                </MenuItem>
              </>
            ) : null}
          </MenuPrimitive.List>
        </MenuPopup>
      </Menu>
    </MenuPrimitive.FilterProvider>
  );
}

const SAVE_OFF = "off";
const SAVE_AUTO = "auto";

function AgentsSection({
  state,
  projects,
  busy,
  onConfigure,
  onSetProjectSaveDestination,
  onInstallSandbox,
  onRefresh,
}: {
  readonly state: ForkSecretsState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly busy: string | null;
  readonly onConfigure: (input: ForkSecretsConfigureInput) => Promise<Outcome>;
  readonly onSetProjectSaveDestination: (
    projectId: ProjectId,
    destination: ForkSecretsSaveDestination | null | "auto",
  ) => Promise<Outcome>;
  readonly onInstallSandbox: () => Promise<Outcome>;
  readonly onRefresh: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const [error, setError] = useState<string | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const choices = saveDestinationChoices(state.accounts);
  const defaultValue = state.defaultSaveDestination
    ? encodeSaveDestination(state.defaultSaveDestination)
    : SAVE_OFF;
  const defaultChoice = choices.find((choice) => choice.value === defaultValue);

  return (
    <SettingsSection title="How agents use secrets">
      <SettingsRow
        title="secure_bash and list_secrets"
        description="Agents in a granted project see aliases, never values. Needs full-access mode."
        control={
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={usageOpen}
            onClick={() => setUsageOpen((open) => !open)}
          >
            {usageOpen ? "Hide example" : "Show example"}
          </Button>
        }
      >
        {usageOpen ? (
          <div className="grid gap-2 pb-3">
            <p className="text-xs text-muted-foreground">
              secure_bash puts each value in an environment variable named after its alias and
              filters it from output.
            </p>
            <CopyableCommand
              command={'PGPASSWORD="$PROD_DB" psql -h db.internal -U app -c "select 1"'}
            />
            <p className="text-xs text-muted-foreground">
              Locking an account or removing a collection or secret grant stops commands using it.
              Every call shows up in the thread, with values replaced by [redacted:ALIAS].
            </p>
          </div>
        ) : null}
      </SettingsRow>
      {state.sandbox.docker ? (
        <DockerRow
          docker={state.sandbox.docker}
          busy={busy}
          onInstall={onInstallSandbox}
          onRefresh={onRefresh}
        />
      ) : (
        <SandboxRow
          state={state}
          busy={busy}
          onConfigure={onConfigure}
          onInstallSandbox={onInstallSandbox}
        />
      )}
      <SettingsRow
        {...searchableSetting("fork-secrets-save")}
        description={
          choices.length === 0
            ? "Sync a collection or folder on an account to let agents save new secrets with save_secret."
            : "Every save_secret opens an approval card to confirm or change the target. Sets the fallback when a project has no collection, folder, or override."
        }
        status={error ? <span className="text-destructive">{error}</span> : null}
        control={
          <Select
            value={defaultChoice?.value ?? SAVE_OFF}
            disabled={busy !== null || choices.length === 0}
            onValueChange={(value) => {
              if (value === null) return;
              const dest = value === SAVE_OFF ? null : decodeSaveDestination(value);
              void onConfigure({ defaultSaveDestination: dest }).then((outcome) =>
                setError(outcome.ok ? null : outcome.message),
              );
            }}
          >
            <SelectTrigger size="sm" aria-label="Default collection for new secrets">
              <SelectValue>{defaultChoice ? defaultChoice.fullLabel : "No default"}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={SAVE_OFF}>No default</SelectItem>
              {choices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.fullLabel}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      >
        {choices.length > 0 && projects.length > 0 ? (
          <ProjectSaveTargets
            state={state}
            projects={projects}
            choices={choices}
            disabled={busy !== null}
            onChange={(projectId, destination) =>
              void onSetProjectSaveDestination(projectId, destination).then((outcome) =>
                setError(outcome.ok ? null : outcome.message),
              )
            }
          />
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}

function ProjectSaveTargets({
  state,
  projects,
  choices,
  disabled,
  onChange,
}: {
  readonly state: ForkSecretsState;
  readonly projects: ReadonlyArray<ProjectOption>;
  readonly choices: ReturnType<typeof saveDestinationChoices>;
  readonly disabled: boolean;
  readonly onChange: (
    projectId: ProjectId,
    destination: ForkSecretsSaveDestination | null | "auto",
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const hasOverride = (project: ProjectOption) =>
    Object.hasOwn(state.projectSaveDestinations, project.id);
  const custom = projects.filter(hasOverride);
  const auto = projects.filter((project) => !hasOverride(project));
  const needle = filter.trim().toLowerCase();
  // Overrides stay in view while collapsed; opening adds the projects on Auto.
  const shown = open
    ? [...custom, ...auto].filter(
        (project) => needle === "" || project.title.toLowerCase().includes(needle),
      )
    : custom;
  const summary =
    custom.length === 0
      ? projects.length === 1
        ? "1 project on Auto"
        : `all ${projects.length} on Auto`
      : auto.length === 0
        ? `${custom.length} custom`
        : `${custom.length} custom · ${auto.length} Auto`;

  return (
    <TooltipProvider delay={0} closeDelay={0}>
      <div className="grid gap-1.5 pt-1 pb-3">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
          {auto.length > 0 ? (
            <DisclosureToggle open={open} onToggle={() => setOpen(!open)}>
              Per-project save targets
              <span className="font-normal text-muted-foreground">{summary}</span>
            </DisclosureToggle>
          ) : (
            <p className="text-xs font-medium text-foreground">
              Per-project save targets
              <span className="ms-1.5 font-normal text-muted-foreground">{summary}</span>
            </p>
          )}
          {open && projects.length > ITEM_FILTER_THRESHOLD ? (
            <div className="w-48">
              <Input
                size="sm"
                aria-label="Filter projects"
                placeholder="Filter projects"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
          ) : null}
        </div>
        {shown.map((project) => {
          const override = hasOverride(project)
            ? state.projectSaveDestinations[project.id]
            : undefined;
          const autoChoice = resolveAutoSaveDestination(state, project.id);
          const autoLabel = autoChoice ? `Auto (${autoChoice.fullLabel})` : "Auto (choose in card)";
          const currentValue =
            override === undefined
              ? SAVE_AUTO
              : override === null
                ? SAVE_OFF
                : encodeSaveDestination(override);
          const currentLabel =
            override === undefined
              ? autoLabel
              : override === null
                ? "Don't save"
                : (choices.find((c) => c.value === currentValue)?.fullLabel ??
                  "Auto (choose in card)");
          return (
            <div
              key={project.id}
              className="flex items-center justify-between gap-2 py-0.5 text-xs"
            >
              <InstantPathTooltip
                path={project.workspaceRoot}
                side="top"
                render={<span className="truncate text-foreground" />}
              >
                {project.title}
              </InstantPathTooltip>
              <Select
                value={currentValue}
                disabled={disabled}
                onValueChange={(value) => {
                  if (value === null) return;
                  const next =
                    value === SAVE_AUTO
                      ? "auto"
                      : value === SAVE_OFF
                        ? null
                        : decodeSaveDestination(value);
                  if (next === null && value !== SAVE_OFF) return;
                  onChange(project.id, next);
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`Save destination for ${project.title}`}
                  className="max-w-xs"
                >
                  <SelectValue>{currentLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={SAVE_AUTO}>{autoLabel}</SelectItem>
                  <SelectItem value={SAVE_OFF}>Don't save</SelectItem>
                  {choices.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.fullLabel}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          );
        })}
        {open && shown.length === 0 ? (
          <p className="text-xs text-muted-foreground">No projects match “{filter}”.</p>
        ) : null}
      </div>
    </TooltipProvider>
  );
}

function DockerRow({
  docker,
  busy,
  onInstall,
  onRefresh,
}: {
  readonly docker: ForkSecretsDocker;
  readonly busy: string | null;
  readonly onInstall: () => Promise<Outcome>;
  readonly onRefresh: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const [error, setError] = useState<string | null>(null);
  const installing = busy === "install-sandbox";
  const install = () =>
    void onInstall().then((outcome) => setError(outcome.ok ? null : outcome.message));
  const detail = installing
    ? "Building the secure runner. The first build downloads about 400 MB and takes a few minutes…"
    : docker.status === "docker_missing"
      ? "Docker isn't installed. Install Docker Desktop, start it, then check again."
      : docker.status === "engine_unavailable"
        ? "Docker Desktop isn't running, or isn't using Linux containers. Start it, then check again."
        : docker.status === "runner_missing"
          ? `Docker ${docker.serverVersion ?? ""} is running. Install the secure runner to let agents run commands with secrets.`
          : `Docker ${docker.serverVersion ?? ""} · secure runner installed.`;
  return (
    <SettingsRow
      {...searchableSetting("fork-secrets-docker")}
      description={
        <>
          On Windows, secret-backed commands run only in a Linux container holding just the project,
          with no host logins or SSH keys. A thread's container ends on lock, revocation, or an hour
          idle.
          <span className="mt-1 block">{detail}</span>
        </>
      }
      status={error ? <span className="text-destructive">{error}</span> : null}
      control={
        installing ? (
          <Spinner />
        ) : docker.status === "runner_missing" ? (
          <Button size="xs" disabled={busy !== null} onClick={install}>
            <DownloadIcon /> Install secure runner
          </Button>
        ) : docker.status === "ready" ? null : (
          <RetryButton onClick={onRefresh} />
        )
      }
    />
  );
}

function SandboxRow({
  state,
  busy,
  onConfigure,
  onInstallSandbox,
}: {
  readonly state: ForkSecretsState;
  readonly busy: string | null;
  readonly onConfigure: (input: ForkSecretsConfigureInput) => Promise<Outcome>;
  readonly onInstallSandbox: () => Promise<Outcome>;
}) {
  const searchableSetting = useSearchableSetting();
  const [error, setError] = useState<string | null>(null);
  const { sandbox } = state;
  const outdated =
    sandbox.managed &&
    sandbox.installVersion !== null &&
    sandbox.version !== sandbox.installVersion;
  const installing = busy === "install-sandbox";
  const toggle = async (enabled: boolean) => {
    if (enabled && sandbox.path === null) {
      const installed = await onInstallSandbox();
      if (!installed.ok) {
        setError(installed.message);
        return;
      }
    }
    const outcome = await onConfigure({ sandbox: enabled });
    setError(outcome.ok ? null : outcome.message);
  };
  const install = () =>
    void onInstallSandbox().then((outcome) => setError(outcome.ok ? null : outcome.message));
  const location =
    sandbox.path === null
      ? sandbox.installVersion === null
        ? "nono has no build for this host, and none is installed."
        : `T3 installs nono ${sandbox.installVersion} when you turn this on.`
      : `nono ${sandbox.version ?? ""} at ${sandbox.path}${sandbox.managed ? " (installed by T3)" : ""}`;
  return (
    <SettingsRow
      {...searchableSetting("fork-secrets-sandbox")}
      description={
        <>
          Secret-backed commands run only in nono: clean environment, empty home, writes only to the
          project and temp folders, no host logins or SSH keys (~/.ssh config stays readable).
          <span className="mt-1 block">{installing ? "Installing nono…" : location}</span>
        </>
      }
      status={error ? <span className="text-destructive">{error}</span> : null}
      control={
        <div className="flex items-center gap-1.5">
          {installing ? <Spinner /> : null}
          {outdated && !installing ? (
            <Button size="xs" variant="outline" disabled={busy !== null} onClick={install}>
              <DownloadIcon /> Update to {sandbox.installVersion}
            </Button>
          ) : null}
          <Switch
            checked={sandbox.enabled}
            disabled={busy !== null || (sandbox.path === null && sandbox.installVersion === null)}
            aria-label="Run secret commands in a sandbox"
            onCheckedChange={(enabled) => void toggle(enabled)}
          />
        </div>
      }
    />
  );
}
