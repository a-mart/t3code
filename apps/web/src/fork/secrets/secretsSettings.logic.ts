/* oxlint-disable t3code/no-untranslated-copy -- fork settings ship in English only */
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeHttpBaseUrl,
  type ConnectionCatalogEntry,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  forkSecretAccountDisplayName,
  forkSecretCollectionGrant,
  forkSecretCollectionGrantIncludes,
  forkSecretCollectionLabel,
  forkSecretEffectiveGrantIncludes,
  isValidForkSecretAlias,
  type ForkSecretGrant,
  type ForkSecretItem,
  type ForkSecretsAccountState,
  type ForkSecretsCollection,
  type ForkSecretsSaveDestination,
  type ForkSecretsState,
} from "@t3tools/contracts/fork/secrets";

export type UnlockTransportProblem = "relay" | "plaintext";

/**
 * Refuses sending master passwords over T3 Connect (Cloudflare edge) or plaintext LAN/public HTTP.
 * Client-side safeguard; loopback, tailnet, vpn, ssh, and HTTPS are allowed.
 */
export function unlockTransportProblem(
  entry: ConnectionCatalogEntry,
  prepared: PreparedConnection | null,
): UnlockTransportProblem | null {
  if (prepared === null) return null;
  if (prepared.target._tag === "RelayConnectionTarget") return "relay";
  const route = connectionRoutes(entry).find(
    (candidate) => connectionRouteId(candidate.target) === connectionRouteId(prepared.target),
  );
  const kind = route === undefined ? null : connectionRouteKind(route);
  if (kind === "relay") return "relay";
  if (kind === "loopback" || kind === "tailnet" || kind === "vpn" || kind === "ssh") return null;
  const httpBaseUrl =
    (route === undefined ? null : routeHttpBaseUrl(route)) ?? prepared.httpBaseUrl;
  return httpBaseUrl.startsWith("https:") ? null : "plaintext";
}

export const BITWARDEN_SERVERS = [
  { id: "us", label: "Bitwarden.com", url: null },
  { id: "eu", label: "Bitwarden.eu", url: "https://vault.bitwarden.eu" },
  { id: "self-hosted", label: "Self-hosted", url: null },
] as const;
export type BitwardenServerChoice = (typeof BITWARDEN_SERVERS)[number]["id"];

export function bitwardenServerChoice(serverUrl: string | null): BitwardenServerChoice {
  if (serverUrl === null || serverUrl === "https://vault.bitwarden.com") return "us";
  return serverUrl === "https://vault.bitwarden.eu" ? "eu" : "self-hosted";
}

export function serverHost(serverUrl: string | null): string {
  if (serverUrl === null) return "bitwarden.com";
  try {
    return new URL(serverUrl).host.replace(/^vault\./, "");
  } catch {
    return serverUrl;
  }
}

export function grantSummary(
  grant: ForkSecretGrant,
  projectName: (projectId: ProjectId) => string | null,
): string {
  if (grant === "all") return "All projects";
  if (grant.length === 0) return "No projects";
  if (grant.length === 1) return projectName(grant[0]!) ?? "1 removed project";
  return `${grant.length} projects`;
}

/** Projects granted to `item` through any synced collection that contains it. */
export function inheritedCollectionGrant(
  item: ForkSecretItem,
  collections: ReadonlyArray<ForkSecretsCollection>,
): ForkSecretGrant {
  const projectIds = new Set<ProjectId>();
  for (const collection of collections) {
    if (!item.collectionIds.includes(collection.id)) continue;
    const grant = forkSecretCollectionGrant(collection);
    if (grant === "all") return "all";
    for (const id of grant) projectIds.add(id);
  }
  return [...projectIds];
}

/** Effective grant combining direct item grants and synced collection grants. */
export function effectiveItemGrant(
  item: ForkSecretItem,
  collections: ReadonlyArray<ForkSecretsCollection>,
): ForkSecretGrant {
  if (item.grant === "all") return "all";
  const inherited = inheritedCollectionGrant(item, collections);
  if (inherited === "all") return "all";
  return [...new Set([...item.grant, ...inherited])];
}

/** The grant after toggling one project, keeping removed projects out. */
export function toggleProjectGrant(
  grant: ForkSecretGrant,
  projectId: ProjectId,
  allProjectIds: ReadonlyArray<ProjectId>,
): ForkSecretGrant {
  const current = grant === "all" ? allProjectIds : grant;
  return current.includes(projectId)
    ? current.filter((id) => id !== projectId)
    : [...current, projectId];
}

export function aliasProblem(
  alias: string,
  items: ReadonlyArray<ForkSecretItem>,
  itemId: string,
): string | null {
  if (alias.length === 0) return "Enter an alias.";
  if (!isValidForkSecretAlias(alias)) {
    return "Use capital letters, digits, and underscores, starting with a letter. Shell names like PATH are reserved.";
  }
  return items.some((item) => item.itemId !== itemId && item.alias === alias)
    ? "Another secret in this account already uses that alias."
    : null;
}

export function matchesSecretQuery(
  item: ForkSecretItem,
  query: string,
  accountLabel?: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return [item.name, item.alias, item.username ?? "", accountLabel ?? ""].some((field) =>
    field.toLowerCase().includes(needle),
  );
}

export interface SecretGroup {
  /** Composite key `<accountId>:<collectionId>` or `<accountId>:other`. */
  readonly id: string;
  readonly account: ForkSecretsAccountState;
  readonly collection: ForkSecretsCollection | null;
  readonly items: ReadonlyArray<ForkSecretItem>;
}

const OTHER_GROUP_ID = "other";

/**
 * Items under the first synced collection they belong to within their owning account, so an item
 * in two collections appears once. Collections without items are left out.
 */
export function groupSecretsByAccountCollection(
  accounts: ReadonlyArray<ForkSecretsAccountState>,
  query: string,
): ReadonlyArray<SecretGroup> {
  const groups: Array<SecretGroup> = [];
  for (const account of accounts) {
    const accountName = forkSecretAccountDisplayName(account);
    const matched = account.items.filter((item) => matchesSecretQuery(item, query, accountName));
    const byCollection = new Map<string, Array<ForkSecretItem>>();
    const other: Array<ForkSecretItem> = [];
    for (const item of matched) {
      const home = account.selectedCollections.find((collection) =>
        item.collectionIds.includes(collection.id),
      );
      if (home === undefined) {
        other.push(item);
        continue;
      }
      const list = byCollection.get(home.id) ?? [];
      list.push(item);
      byCollection.set(home.id, list);
    }
    for (const collection of account.selectedCollections) {
      const grouped = byCollection.get(collection.id);
      if (grouped !== undefined) {
        groups.push({
          id: `${account.id}:${collection.id}`,
          account,
          collection,
          items: grouped,
        });
      }
    }
    if (other.length > 0) {
      groups.push({
        id: `${account.id}:${OTHER_GROUP_ID}`,
        account,
        collection: null,
        items: other,
      });
    }
  }
  return groups;
}

/** The grant with `projectIds` added; one for every project stays that way. */
export function addProjectsToGrant(
  grant: ForkSecretGrant,
  projectIds: ReadonlyArray<ProjectId>,
): ForkSecretGrant {
  if (grant === "all") return "all";
  return [...grant, ...projectIds.filter((id) => !grant.includes(id))];
}

/**
 * Finds items whose alias collides with another account's item in at least one project.
 * Keyed by `${accountId}:${itemId}` -> colliding project IDs.
 */
export function findProjectAliasCollisions(
  accounts: ReadonlyArray<ForkSecretsAccountState>,
  allProjectIds: ReadonlyArray<ProjectId>,
): ReadonlyMap<string, ReadonlyArray<ProjectId>> {
  const collisions = new Map<string, Set<ProjectId>>();
  for (const projectId of allProjectIds) {
    const byAlias = new Map<string, Array<string>>();
    for (const account of accounts) {
      for (const item of account.items) {
        if (!forkSecretEffectiveGrantIncludes(item, account.selectedCollections, projectId)) {
          continue;
        }
        const key = `${account.id}:${item.itemId}`;
        const list = byAlias.get(item.alias) ?? [];
        list.push(key);
        byAlias.set(item.alias, list);
      }
    }
    for (const keys of byAlias.values()) {
      if (keys.length < 2) continue;
      for (const key of keys) {
        const set = collisions.get(key) ?? new Set<ProjectId>();
        set.add(projectId);
        collisions.set(key, set);
      }
    }
  }
  return new Map([...collisions.entries()].map(([key, set]) => [key, [...set]]));
}

const DEST_SEP = "::";

export function encodeSaveDestination(dest: ForkSecretsSaveDestination): string {
  return `${dest.accountId}${DEST_SEP}${dest.collectionId}`;
}

export function decodeSaveDestination(value: string): ForkSecretsSaveDestination | null {
  const index = value.indexOf(DEST_SEP);
  if (index <= 0 || index === value.length - DEST_SEP.length) return null;
  return {
    accountId: value.slice(0, index),
    collectionId: value.slice(index + DEST_SEP.length),
  };
}

export interface SaveDestinationChoice {
  readonly value: string;
  readonly accountId: string;
  readonly collectionId: string;
  readonly accountLabel: string;
  readonly organizationName: string | null;
  readonly collectionName: string;
  readonly collectionLabel: string;
  readonly fullLabel: string;
  readonly unlocked: boolean;
}

export function saveDestinationChoices(
  accounts: ReadonlyArray<ForkSecretsAccountState>,
): ReadonlyArray<SaveDestinationChoice> {
  const multi = accounts.length > 1;
  const choices: Array<SaveDestinationChoice> = [];
  for (const account of accounts) {
    const accountLabel = forkSecretAccountDisplayName(account);
    for (const collection of account.selectedCollections) {
      const colLabel = forkSecretCollectionLabel(collection);
      choices.push({
        value: encodeSaveDestination({ accountId: account.id, collectionId: collection.id }),
        accountId: account.id,
        collectionId: collection.id,
        accountLabel,
        organizationName: collection.organizationName,
        collectionName: collection.name,
        collectionLabel: colLabel,
        fullLabel: multi ? `${accountLabel} · ${colLabel}` : colLabel,
        unlocked: account.status === "ready",
      });
    }
  }
  choices.sort(
    (left, right) =>
      left.accountLabel.localeCompare(right.accountLabel) ||
      (left.organizationName ?? "").localeCompare(right.organizationName ?? "") ||
      left.collectionName.localeCompare(right.collectionName),
  );
  return choices;
}

/** Mirrors server `buildSaveOptions` auto-resolution (unlocked destinations first, same sort order). */
export function resolveAutoSaveDestination(
  state: ForkSecretsState,
  projectId: ProjectId,
): SaveDestinationChoice | null {
  const allChoices = saveDestinationChoices(state.accounts);
  const unlockedChoices = allChoices.filter((choice) => choice.unlocked);
  const pool = unlockedChoices.length > 0 ? unlockedChoices : allChoices;
  const byValue = new Map(pool.map((choice) => [choice.value, choice]));
  const hostDefault =
    state.defaultSaveDestination === null
      ? null
      : (byValue.get(encodeSaveDestination(state.defaultSaveDestination)) ?? null);

  const explicitMatches: Array<SaveDestinationChoice> = [];
  const anyMatches: Array<SaveDestinationChoice> = [];
  for (const choice of pool) {
    const account = state.accounts.find((a) => a.id === choice.accountId);
    const collection = account?.selectedCollections.find((c) => c.id === choice.collectionId);
    if (collection === undefined || !forkSecretCollectionGrantIncludes(collection, projectId)) {
      continue;
    }
    anyMatches.push(choice);
    const grant = forkSecretCollectionGrant(collection);
    if (grant !== "all" && grant.includes(projectId)) {
      explicitMatches.push(choice);
    }
  }
  const associated = explicitMatches.length > 0 ? explicitMatches : anyMatches;
  if (associated.length > 0) {
    if (hostDefault !== null && associated.some((c) => c.value === hostDefault.value)) {
      return hostDefault;
    }
    return associated[0]!;
  }
  return hostDefault;
}
