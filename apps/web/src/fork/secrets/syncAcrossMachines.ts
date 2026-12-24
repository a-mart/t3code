import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSummaries } from "../../state/presentation";
import { readEnvironmentScopeDenied } from "../../state/session";
import { forkSecrets } from "./secretsAtoms";

/**
 * Triggers a best-effort Bitwarden refresh for the saved account on every other
 * connected T3 machine this client can manage. Runs against the app registry so
 * it finishes even after the save card unmounts.
 */
export function syncBitwardenAccountAcrossConnectedEnvironments(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly email: string | null | undefined;
  readonly serverUrl: string | null | undefined;
  readonly eventId: string;
}): void {
  const email = input.email?.trim() ?? "";
  if (email.length === 0) return;
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  for (const environmentId of connectedIds) {
    if (environmentId === input.sourceEnvironmentId) continue;
    if (readEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope)) continue;
    void runAtomCommand(
      appAtomRegistry,
      forkSecrets.syncMatchingAccount,
      {
        environmentId,
        input: {
          email,
          serverUrl: input.serverUrl ?? null,
          eventId: input.eventId,
        },
      },
      {
        label: "sync Bitwarden on linked machine",
        reportFailure: false,
        reportDefect: false,
      },
    );
  }
}
