// oxlint-disable t3code/no-mock-soup-in-tests -- fork card is tested against mocked RPC atoms
import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_SECRET_SAVE_TURN_ITEM_PREFIX,
  type ForkSecretPendingSave,
} from "@t3tools/contracts/fork/secrets";
import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

type Command = (input: unknown) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;

const state = vi.hoisted(() => ({
  pendingSave: null as ForkSecretPendingSave | null,
  commands: new Map<string, Command>(),
  syncedAcrossMachines: [] as Array<{
    readonly sourceEnvironmentId: EnvironmentId;
    readonly email: string | null | undefined;
    readonly serverUrl: string | null | undefined;
    readonly eventId: string;
  }>,
}));

vi.mock(import("./syncAcrossMachines"), () => ({
  syncBitwardenAccountAcrossConnectedEnvironments: (input) => {
    state.syncedAcrossMachines.push(input);
  },
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => false) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.pendingSave,
    error: null,
    isPending: false,
    isSuccess: true,
    dataUpdatedAt: 1,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    ...(await original()),
    useAtomCommand: ((_command: unknown, options: { readonly label: string }) =>
      async (request: { readonly input: unknown }) => {
        const handler = state.commands.get(options.label);
        return handler ? handler(request.input) : AsyncResult.success({});
      }) as never,
  };
});

import { SecretRequestCard } from "../../components/chat/SecretRequestCard";

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");

const makeItem = (overrides: Partial<SecretRequestItem> = {}): SecretRequestItem =>
  ({
    id: TurnItemId.make("turn-item:secret-request:1"),
    type: "secret_request",
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: "Deploy token",
    startedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    label: "Deploy token",
    reason: "Needed for one-off deploy",
    secretStatus: "pending",
    ...overrides,
  }) as SecretRequestItem;

describe("SecretRequestCard (one-time vs Bitwarden save)", () => {
  it("clearly marks one-time secret requests as temporary and not saved to Bitwarden", async () => {
    state.commands.clear();
    state.pendingSave = null;
    await using screen = await render(
      <SecretRequestCard environmentId={envId} item={makeItem()} visibility="local" />,
    );

    await expect.element(screen.getByText("One-time use")).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Use once" })).toBeInTheDocument();
    await expect
      .element(
        screen.getByText("Used once by the agent, never shown in chat and not saved to Bitwarden"),
      )
      .toBeInTheDocument();
  });

  it("shows Bitwarden item metadata, target account & collection picker, and submits chosen destination", async () => {
    state.commands.clear();
    state.syncedAcrossMachines.length = 0;
    const saveItemId = TurnItemId.make(`${FORK_SECRET_SAVE_TURN_ITEM_PREFIX}thread:1`);
    state.pendingSave = {
      turnItemId: saveItemId,
      threadId,
      projectId,
      mode: "input",
      alias: "STRIPE_API_KEY",
      name: "Stripe API Key",
      kind: "login",
      username: "billing-bot",
      reason: "Used by checkout tests",
      commandPreview: null,
      defaultDestination: { accountId: "acc-1", collectionId: "col-a" },
      destinations: [
        {
          accountId: "acc-1",
          accountLabel: "Work A",
          accountEmail: "adam@orga.com",
          collectionId: "col-a",
          organizationName: "Org A",
          collectionName: "Infra",
          associatedWithProject: true,
        },
        {
          accountId: "acc-2",
          accountLabel: "Work B",
          accountEmail: "adam@orgb.com",
          collectionId: "col-b",
          organizationName: "Org B",
          collectionName: "Shared",
          associatedWithProject: false,
        },
      ],
      lockedAccounts: ["Personal"],
    };
    const submitted: Array<unknown> = [];
    state.commands.set("save secret to Bitwarden", async (input) => {
      submitted.push(input);
      return AsyncResult.success({
        status: "saved",
        alias: "STRIPE_API_KEY",
        accountLabel: "Work B",
        collectionLabel: "Org B / Shared",
        accountEmail: "adam@orgb.com",
        accountServerUrl: "https://vault.bitwarden.eu",
      });
    });

    await using screen = await render(
      <SecretRequestCard
        environmentId={envId}
        item={makeItem({ id: saveItemId, label: "Stripe API Key" })}
        visibility="local"
      />,
    );

    await expect
      .element(screen.getByRole("button", { name: "Save to Bitwarden" }))
      .toBeInTheDocument();
    await expect.element(screen.getByText("STRIPE_API_KEY")).toBeInTheDocument();
    await expect.element(screen.getByText("billing-bot")).toBeInTheDocument();
    await expect
      .element(screen.getByText(/Locked accounts not shown: Personal/))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Work A · Org A / Infra")).toBeInTheDocument();

    // Switch target account & collection before saving.
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(screen.getByRole("option", { name: "Work B · Org B / Shared" }));
    await userEvent.fill(
      screen.getByPlaceholder("Enter or paste the secret to save"),
      "sk_live_12345",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save to Bitwarden" }));

    await vi.waitFor(() =>
      expect(submitted).toEqual([
        {
          threadId,
          turnItemId: saveItemId,
          answer: {
            type: "save",
            accountId: "acc-2",
            collectionId: "col-b",
            secret: "sk_live_12345",
          },
        },
      ]),
    );
    expect(state.syncedAcrossMachines).toEqual([
      {
        sourceEnvironmentId: envId,
        email: "adam@orgb.com",
        serverUrl: "https://vault.bitwarden.eu",
        eventId: saveItemId,
      },
    ]);
  });

  it("shows command preview approval without a password box for command-generated secrets", async () => {
    state.commands.clear();
    const saveItemId = TurnItemId.make(`${FORK_SECRET_SAVE_TURN_ITEM_PREFIX}thread:cmd`);
    state.pendingSave = {
      turnItemId: saveItemId,
      threadId,
      projectId,
      mode: "command",
      alias: "WEBHOOK_SECRET",
      name: "Webhook signing secret",
      kind: "login",
      username: null,
      reason: "Generate a fresh webhook signing key",
      commandPreview: "openssl rand -hex 32",
      defaultDestination: { accountId: "acc-1", collectionId: "col-a" },
      destinations: [
        {
          accountId: "acc-1",
          accountLabel: "Work A",
          accountEmail: "adam@orga.com",
          collectionId: "col-a",
          organizationName: "Org A",
          collectionName: "Infra",
          associatedWithProject: true,
        },
      ],
      lockedAccounts: [],
    };
    const submitted: Array<unknown> = [];
    state.commands.set("save secret to Bitwarden", async (input) => {
      submitted.push(input);
      return AsyncResult.success({
        status: "saved",
        alias: "WEBHOOK_SECRET",
        accountLabel: "Work A",
        collectionLabel: "Org A / Infra",
      });
    });

    await using screen = await render(
      <SecretRequestCard
        environmentId={envId}
        item={makeItem({ id: saveItemId, label: "Webhook signing secret" })}
        visibility="local"
      />,
    );

    await expect.element(screen.getByText("openssl rand -hex 32")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Generate & save to Bitwarden" }));

    await vi.waitFor(() =>
      expect(submitted).toEqual([
        {
          threadId,
          turnItemId: saveItemId,
          answer: {
            type: "save",
            accountId: "acc-1",
            collectionId: "col-a",
          },
        },
      ]),
    );
  });

  it("shows an ended notice when the server returns null for a save card", async () => {
    state.commands.clear();
    state.pendingSave = null;
    const saveItemId = TurnItemId.make(`${FORK_SECRET_SAVE_TURN_ITEM_PREFIX}thread:ended`);

    await using screen = await render(
      <SecretRequestCard
        environmentId={envId}
        item={makeItem({ id: saveItemId, label: "Old save request" })}
        visibility="local"
      />,
    );

    await expect
      .element(screen.getByText("This Bitwarden save request has ended."))
      .toBeInTheDocument();
  });

  it("keeps the upstream label for completed file secret requests", async () => {
    state.commands.clear();
    await using screen = await render(
      <SecretRequestCard
        environmentId={envId}
        item={makeItem({ delivery: "file", secretStatus: "saved" })}
        visibility="local"
      />,
    );

    expect(screen.getByText(/Provided for one-time use/).query()).toBeNull();
  });
});
