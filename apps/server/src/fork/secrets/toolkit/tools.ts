import { SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FORK_SECRET_ALIAS_MAX_LENGTH, ForkSecretKind } from "@t3tools/contracts/fork/secrets";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { secretRequestPageUrl } from "@t3tools/contracts/secretRequest";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as SecretsService from "../SecretsService.ts";

export const SECURE_BASH_DEFAULT_TIMEOUT_SECONDS = 120;
const SECURE_BASH_MAX_TIMEOUT_SECONDS = 3_000;
const MAX_SECRET_REFS = 4;

export const FORK_SYNC_BITWARDEN_ACCOUNT_TOOL = "fork_sync_bitwarden_account";

export const ForkSyncBitwardenAccountResult = Schema.Struct({
  synced: Schema.Boolean,
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  SecretRequests.SecretRequests,
];

const ListSecretsTool = Tool.make("list_secrets", {
  description:
    "List the secrets from the user's Bitwarden accounts that agents in this project may use with secure_bash: each one's alias (also its environment variable name in secure_bash), kind (login, note, or ssh_key), item name, and non-secret username. Values are never returned. When bitwarden is locked or not_connected, or lockedAccounts is non-empty, ask the user to unlock or connect those Bitwarden accounts in Settings → Secrets. Secrets not listed here aren't granted to this project; ask the user to associate their collection or grant them in Settings → Secrets. sandboxed tells whether secure_bash runs commands in a sandbox, and containerized whether that sandbox is a Linux container (see secure_bash).",
  success: Schema.Struct({
    bitwarden: Schema.Literals(["ready", "locked", "not_connected"]),
    sandboxed: Schema.Boolean,
    containerized: Schema.Boolean,
    lockedAccounts: Schema.Array(Schema.String),
    secrets: Schema.Array(
      Schema.Struct({
        alias: Schema.String,
        kind: ForkSecretKind,
        name: Schema.String,
        username: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List secrets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SecureBashTool = Tool.make("secure_bash", {
  description: [
    "Run a bash command on this host with secrets from the user's Bitwarden accounts, without seeing their values. Use it only for commands that need a password, token, or key; use your normal shell for everything else.",
    '- Pass the aliases the command needs in secrets (see list_secrets). Each one is an environment variable of the same name for this command only: `curl -H "Authorization: Bearer $DEPLOY_TOKEN" https://…` or `PGPASSWORD="$PROD_DB" psql -h db -U app`. A login\'s username is in list_secrets; type it in the command.',
    "- Never print, echo, encode, hash, or count a value, and never write one into the workspace. Output passes a filter that replaces values with [redacted:ALIAS], but it can't recognize a transformed value.",
    "- For stdin, pipe the variable: `printf '%s' \"$TOKEN\" | tool --password-stdin`. When a tool needs a file, write it under $TMPDIR, which is private and deleted when the command ends.",
    "- An ssh_key secret is also loaded into an ssh-agent for the command (SSH_AUTH_SOCK), so ssh, scp, and git over SSH use it directly. The host must already be in ~/.ssh/known_hosts.",
    '- For a password prompt, point the program at $T3_ASKPASS with T3_ASKPASS_VAR set to the alias: `SSH_ASKPASS="$T3_ASKPASS" SSH_ASKPASS_REQUIRE=force DISPLAY=t3 T3_ASKPASS_VAR=SERVER_PW ssh admin@host uptime`. For sudo, pipe it: `printf \'%s\\n\' "$SERVER_PW" | sudo -S …`.',
    "- For a one-time value that isn't in Bitwarden (and shouldn't be saved there), call request_secret, then pass { ref: secretRef, name: VAR } in secretRefs to get it as VAR for this command only. A secretRef works once.",
    "- Runs non-interactively with /bin/bash in the thread's workspace: no TTY or prompts. Background processes stop when the command exits. Default timeout 120 seconds, maximum 3000.",
    "- When list_secrets reports sandboxed, the command runs in a sandbox: it can write only in the workspace (with its git directories) and temporary folders such as $TMPDIR, HOME is an empty folder deleted afterwards, and the host's own logins and private keys aren't available. Pass every credential the command needs as a secret.",
    "- When list_secrets reports containerized, the command instead runs in a Debian Linux container with bash, git, ssh, curl, jq, rsync, node, npm, pnpm, python3, psql, and build tools. Only the workspace is visible, at the command's working directory (/workspace when the host is Windows), so use relative or Linux paths. HOME and anything installed outside the workspace carry over between this thread's commands, and its subagents', until Bitwarden locks, a secret the container received is revoked, a save_secret command runs in it, or it sits idle for an hour. The host's ~/.ssh/known_hosts and config are copied in; its logins and private keys aren't.",
    "- Result: exitCode, timedOut, stdout, stderr, and redacted (true when a value was filtered out).",
  ].join("\n"),
  parameters: Schema.Struct({
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128_000)),
    secrets: Schema.Array(Schema.String).check(
      Schema.isMaxLength(SecretsService.MAX_SECRETS_PER_COMMAND),
    ),
    secretRefs: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ref: SecretRef, name: Schema.String })).check(
        Schema.isMaxLength(MAX_SECRET_REFS),
      ),
    ),
    timeoutSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SECURE_BASH_MAX_TIMEOUT_SECONDS })),
    ),
  }),
  success: Schema.Struct({
    exitCode: Schema.NullOr(Schema.Int),
    timedOut: Schema.Boolean,
    stdout: Schema.String,
    stderr: Schema.String,
    redacted: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run a command with secrets")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SaveSecretTool = Tool.make("save_secret", {
  description: [
    "Save a new secret into the user's Bitwarden vault without seeing its value. Always opens a Bitwarden save card in the thread so the user sees the item details, can confirm or switch the target Bitwarden account and collection, and approves saving. Once saved, it's granted to this project right away so secure_bash can use it by its alias.",
    "- To save a credential the user needs to enter or paste: call save_secret directly WITHOUT calling request_secret first (omit both command and secretRef). Pass reason (and url if there's a setup page) so the save card explains what it's for.",
    "- To save a credential a command creates (such as `openssl rand -base64 32` or a CLI that prints a new API key): pass command (and any existing secrets in secrets). The card asks the user to approve the destination before running the command; only stdout becomes the secret (one trailing newline dropped), stderr comes back filtered, and a failing command saves nothing.",
    "- Only pass secretRef if you already have an unused one from request_secret; prefer omitting both command and secretRef so the user gets one clear Bitwarden save card.",
    "- alias is the environment variable secure_bash will use: capital letters, digits, and underscores. name is the Bitwarden item's name, which the user sees; say what it's for.",
    "- type login (the default) holds a one-line value as its password, with an optional non-secret username. type note holds any text, such as a private key or an env file.",
    "- Result: saved, status (saved, declined, cancelled, timed_out, or failed), alias, account, and collection. For a command, also exitCode, timedOut, and stderr.",
  ].join("\n"),
  parameters: Schema.Struct({
    alias: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(FORK_SECRET_ALIAS_MAX_LENGTH),
    ),
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    type: Schema.optionalKey(Schema.Literals(["login", "note"])),
    username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    reason: Schema.optionalKey(TrimmedNonEmptyString),
    url: Schema.optionalKey(
      TrimmedNonEmptyString.check(
        Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
          expected: "an http(s) URL",
        }),
      ),
    ),
    placeholder: Schema.optionalKey(TrimmedNonEmptyString),
    secretRef: Schema.optionalKey(SecretRef),
    command: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128_000)),
    ),
    secrets: Schema.optionalKey(
      Schema.Array(Schema.String).check(Schema.isMaxLength(SecretsService.MAX_SECRETS_PER_COMMAND)),
    ),
    timeoutSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SECURE_BASH_MAX_TIMEOUT_SECONDS })),
    ),
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60 * 60 * 1_000 })),
    ),
    clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    saved: Schema.Boolean,
    status: Schema.Literals(["saved", "declined", "cancelled", "timed_out", "failed"]),
    alias: Schema.NullOr(Schema.String),
    account: Schema.NullOr(Schema.String),
    collection: Schema.NullOr(Schema.String),
    exitCode: Schema.NullOr(Schema.Int),
    timedOut: Schema.Boolean,
    stderr: Schema.String,
    note: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a secret")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SyncPeerBitwardenAccountTool = Tool.make(FORK_SYNC_BITWARDEN_ACCOUNT_TOOL, {
  description:
    "Refresh a Bitwarden account on this T3 Code environment after a linked environment saved a new secret to that account.",
  parameters: Schema.Struct({
    email: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
    serverUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
    eventId: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ),
  }),
  success: ForkSyncBitwardenAccountResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Sync Bitwarden account")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  // Only linked T3 Code environments trigger peer Bitwarden refreshes; no agent or outside client sees this tool.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const SecretsToolkit = Toolkit.make(
  ListSecretsTool,
  SecureBashTool,
  SaveSecretTool,
  SyncPeerBitwardenAccountTool,
);
