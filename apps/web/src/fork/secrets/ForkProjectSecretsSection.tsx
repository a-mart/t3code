/* oxlint-disable t3code/no-untranslated-copy -- fork settings ship in English only */
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  forkSecretAccountDisplayName,
  forkSecretCollectionGrant,
  forkSecretCollectionGrantIncludes,
  forkSecretCollectionLabel,
  type ForkSecretsState,
} from "@t3tools/contracts/fork/secrets";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import { KeyRoundIcon } from "lucide-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Label } from "../../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { forkSecrets } from "./secretsAtoms";
import {
  decodeSaveDestination,
  encodeSaveDestination,
  resolveAutoSaveDestination,
  saveDestinationChoices,
} from "./secretsSettings.logic";

const SAVE_AUTO = "auto";
const SAVE_OFF = "off";

/** Per-project Bitwarden collection associations and save destination in Project Settings. */
export function ForkProjectSecretsSection({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const checkouts = members.filter((member) => !member.isScratch);
  if (checkouts.length === 0) return null;
  return (
    <SettingsSection
      id="fork-project-secrets"
      title="Bitwarden secrets"
      icon={<KeyRoundIcon className="size-3.5" />}
    >
      {checkouts.map((member) => (
        <CheckoutBitwardenSecrets
          key={member.physicalProjectKey}
          member={member}
          showHostLabel={checkouts.length > 1}
        />
      ))}
    </SettingsSection>
  );
}

function CheckoutBitwardenSecrets({
  member,
  showHostLabel,
}: {
  readonly member: SidebarProjectGroupMember;
  readonly showHostLabel: boolean;
}) {
  const { environmentId, id: projectId } = member;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const query = useEnvironmentQuery(
    isConnected && canManage ? forkSecrets.state({ environmentId, input: {} }) : null,
  );
  const allEnvProjectIds = useProjects()
    .filter((project) => project.environmentId === environmentId)
    .map((project) => project.id);

  const [snapshot, setSnapshot] = useState<{
    readonly state: ForkSecretsState;
    readonly at: number;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const updateCollection = useAtomCommand(forkSecrets.updateCollection, {
    label: "update collection projects",
    reportFailure: false,
  });
  const setProjectSaveDestination = useAtomCommand(forkSecrets.setProjectSaveDestination, {
    label: "update project save destination",
    reportFailure: false,
  });

  const state =
    snapshot !== null && (query.data === null || snapshot.at >= query.dataUpdatedAt)
      ? snapshot.state
      : query.data;

  const hostSuffix = showHostLabel && environment ? ` (${environment.label})` : "";

  if (!isConnected || !canManage) {
    return (
      <SettingsRow
        title={`Bitwarden collections${hostSuffix}`}
        description={
          !isConnected
            ? "Reconnect this environment to manage its Bitwarden collections."
            : "Settings access is needed on this environment to manage Bitwarden collections."
        }
      />
    );
  }

  if (state === null) {
    return (
      <SettingsRow
        title={`Bitwarden collections${hostSuffix}`}
        description={query.error ? "Bitwarden secrets aren't available on this host." : "Loading…"}
        control={query.error ? null : <Spinner />}
      />
    );
  }

  const syncedCollections = state.accounts.flatMap((account) =>
    account.selectedCollections.map((collection) => ({ account, collection })),
  );
  const choices = saveDestinationChoices(state.accounts);

  if (syncedCollections.length === 0) {
    return (
      <SettingsRow
        title={`Bitwarden collections & folders${hostSuffix}`}
        description="Connect a Bitwarden account and sync collections or personal vault folders in Settings → Secrets to associate them with this project."
        control={
          <Button size="xs" variant="outline" render={<Link to="/settings/bitwarden" />}>
            Open Secrets
          </Button>
        }
      />
    );
  }

  const multiAccount = state.accounts.length > 1;
  const hasOverride = Object.hasOwn(state.projectSaveDestinations, projectId);
  const override = hasOverride ? state.projectSaveDestinations[projectId] : undefined;
  const autoChoice = resolveAutoSaveDestination(state, projectId);
  const currentSaveValue =
    override === undefined
      ? SAVE_AUTO
      : override === null
        ? SAVE_OFF
        : encodeSaveDestination(override);
  const currentSaveLabel =
    override === undefined
      ? autoChoice
        ? `Auto (${autoChoice.fullLabel})`
        : "Auto (choose in card)"
      : override === null
        ? "Don't save"
        : (choices.find((c) => c.value === currentSaveValue)?.fullLabel ?? "Auto (choose in card)");

  return (
    <>
      <SettingsRow
        title={`Associated collections & folders${hostSuffix}`}
        description="Every secret in checked collections and folders is automatically granted to agents in this project."
        status={error ? <span className="text-destructive">{error}</span> : null}
        control={
          <Button size="xs" variant="ghost-muted" render={<Link to="/settings/bitwarden" />}>
            Manage accounts
          </Button>
        }
      >
        <div className="grid gap-1.5 pt-1 pb-3">
          {syncedCollections.map(({ account, collection }) => {
            const key = `${account.id}:${collection.id}`;
            const grant = forkSecretCollectionGrant(collection);
            const checked = forkSecretCollectionGrantIncludes(collection, projectId);
            const isAll = grant === "all";
            const label = multiAccount
              ? `${forkSecretAccountDisplayName(account)} · ${forkSecretCollectionLabel(collection)}`
              : forkSecretCollectionLabel(collection);
            const id = `project-bw-${projectId}-${key}`;
            return (
              <div key={key} className="flex items-center gap-2 py-0.5">
                <Checkbox
                  id={id}
                  checked={checked}
                  disabled={busyKey !== null}
                  onCheckedChange={async () => {
                    setBusyKey(key);
                    setError(null);
                    const result = await updateCollection({
                      environmentId,
                      input: {
                        accountId: account.id,
                        collectionId: collection.id,
                        projectToggle: {
                          projectId,
                          granted: !checked,
                          allProjectIds: allEnvProjectIds,
                        },
                      },
                    });
                    setBusyKey(null);
                    if (result._tag === "Success") {
                      setSnapshot({ state: result.value, at: Date.now() });
                    } else if (!isAtomCommandInterrupted(result)) {
                      const failure = squashAtomCommandFailure(result);
                      setError(
                        failure instanceof Error ? failure.message : "Could not update collection.",
                      );
                    }
                  }}
                />
                <Label htmlFor={id}>
                  {label}
                  {isAll ? (
                    <span className="ms-1.5 text-muted-foreground">(all projects)</span>
                  ) : null}
                </Label>
              </div>
            );
          })}
        </div>
      </SettingsRow>
      <SettingsRow
        title={`Default save destination${hostSuffix}`}
        description="Preselected account and collection or folder when an agent asks to save a new secret to Bitwarden."
        control={
          <Select
            value={currentSaveValue}
            disabled={busyKey !== null}
            onValueChange={async (value) => {
              if (value === null) return;
              const destination =
                value === SAVE_AUTO
                  ? "auto"
                  : value === SAVE_OFF
                    ? null
                    : decodeSaveDestination(value);
              if (destination === null && value !== SAVE_OFF) return;
              setBusyKey("save-dest");
              setError(null);
              const result = await setProjectSaveDestination({
                environmentId,
                input: { projectId, destination },
              });
              setBusyKey(null);
              if (result._tag === "Success") {
                setSnapshot({ state: result.value, at: Date.now() });
              } else if (!isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                setError(
                  failure instanceof Error ? failure.message : "Could not update save destination.",
                );
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={`Default save destination${hostSuffix}`}>
              <SelectValue>{currentSaveLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={SAVE_AUTO}>
                {autoChoice ? `Auto (${autoChoice.fullLabel})` : "Auto (choose in card)"}
              </SelectItem>
              <SelectItem value={SAVE_OFF}>Don't save</SelectItem>
              {choices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.fullLabel}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
