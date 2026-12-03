import { EnvironmentId, ProjectId, type ForkSecretsState } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

// Switches take their size from the app's theme variables.
import "~/index.css";
import { render } from "../../../test/render";

type Command = (input: unknown) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

const state = vi.hoisted(() => ({
  server: null as unknown as ForkSecretsState,
  queried: null as unknown as ForkSecretsState,
  queriedAt: 0,
  projects: [] as Array<{
    readonly id: ProjectId;
    readonly title: string;
    readonly environmentId: EnvironmentId;
  }>,
  commands: new Map<string, Command>(),
}));

vi.mock(import("~/state/session"), async (original) => {
  const Option = await import("effect/Option");
  return {
    ...(await original()),
    useEnvironmentScope: (() => true) as never,
    usePreparedConnection: (() => Option.none()) as never,
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
}));
vi.mock(import("~/state/query"), async (original) => {
  const { useReducer } = await import("react");
  return {
    ...(await original()),
    useEnvironmentQuery: (() => {
      const [, rerender] = useReducer((count: number) => count + 1, 0);
      return {
        data: state.queried,
        error: null,
        dataUpdatedAt: state.queriedAt,
        refresh: () => {
          state.queried = state.server;
          state.queriedAt = Date.now() + 1;
          rerender();
        },
      };
    }) as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    ...(await original()),
    useAtomCommand: ((_command: unknown, options: { readonly label: string }) =>
      async (request: { readonly input: unknown }) => {
        const command = state.commands.get(options.label);
        return command ? command(request.input) : AsyncResult.success(state.server);
      }) as never,
  };
});
vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ environment: { label: "dev1", entry: {} } })) as never,
}));

import { SecretsSettingsPanel } from "./SecretsSettingsPanel";

const envId = EnvironmentId.make("environment");

function setup() {
  state.commands.clear();
  state.projects = [
    { id: projectA, title: "Alpha", environmentId: envId },
    { id: projectB, title: "Beta", environmentId: envId },
  ];
  state.server = {
    cliStatus: "ready",
    cli: {
      path: "/usr/local/bin/bw",
      version: "2026.10.0",
      configuredPath: null,
      managed: false,
      installVersion: "2026.10.0",
    },
    accounts: [],
    defaultSaveDestination: null,
    projectSaveDestinations: {},
    secureCommandsSupported: true,
    sandbox: {
      enabled: false,
      path: null,
      version: null,
      managed: false,
      installVersion: "0.80.0",
    },
  };
  state.queried = state.server;
  state.queriedAt = 0;
}

describe("SecretsSettingsPanel", () => {
  it("starts collapsed by collection and grants a whole collection at once", async () => {
    setup();
    const collection = (id: string, name: string) => ({
      id,
      organizationId: "org",
      organizationName: "Acme",
      name,
    });
    const item = (itemId: string, collectionId: string) => ({
      itemId,
      name: `${itemId} secret`,
      kind: "login" as const,
      username: null,
      collectionIds: [collectionId],
      alias: itemId.toUpperCase(),
      grant: [] as ReadonlyArray<never>,
    });
    state.server = {
      ...state.server,
      accounts: [
        {
          id: "default",
          label: "Work",
          status: "ready",
          email: "adam@acme.com",
          serverUrl: null,
          loginCommand: null,
          availableCollections: [collection("infra", "Infra"), collection("billing", "Billing")],
          selectedCollections: [collection("infra", "Infra"), collection("billing", "Billing")],
          items: [item("db", "infra"), item("deploy", "infra"), item("stripe", "billing")],
          lastSyncedAt: null,
          keepUnlocked: false,
        },
      ],
    };
    state.queried = state.server;
    const updates: Array<unknown> = [];
    state.commands.set("update secret", async (input) => {
      updates.push(input);
      return AsyncResult.success(state.server);
    });
    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);

    expect(screen.getByText("db secret").query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^Acme \/ Infra/ }));
    await expect.element(screen.getByText("db secret")).toBeInTheDocument();
    expect(screen.getByText("stripe secret").query()).toBeNull();

    await userEvent.click(screen.getByLabelText("Select all secrets in Acme / Infra"));
    await expect.element(screen.getByText("2 selected")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Grant 2" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Grant to all projects" }));

    await vi.waitFor(() =>
      expect(updates).toEqual([
        { accountId: "default", itemId: "db", grant: "all" },
        { accountId: "default", itemId: "deploy", grant: "all" },
      ]),
    );
  });

  it("associates a synced collection from one of multiple accounts with a project", async () => {
    setup();
    const colA = { id: "col-a", organizationId: "org-a", organizationName: "Org A", name: "Infra" };
    const colB = { id: "col-b", organizationId: "org-b", organizationName: "Org B", name: "Prod" };
    state.server = {
      ...state.server,
      accounts: [
        {
          id: "acc-1",
          label: "Work A",
          status: "ready",
          email: "adam@orga.com",
          serverUrl: null,
          loginCommand: null,
          availableCollections: [colA],
          selectedCollections: [colA],
          items: [],
          lastSyncedAt: null,
          keepUnlocked: true,
        },
        {
          id: "acc-2",
          label: "Work B",
          status: "ready",
          email: "adam@orgb.com",
          serverUrl: "https://vault.bitwarden.eu",
          loginCommand: null,
          availableCollections: [colB],
          selectedCollections: [colB],
          items: [],
          lastSyncedAt: null,
          keepUnlocked: false,
        },
      ],
    };
    state.queried = state.server;
    const collectionUpdates: Array<unknown> = [];
    state.commands.set("update collection projects", async (input) => {
      collectionUpdates.push(input);
      return AsyncResult.success(state.server);
    });

    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);
    await expect.element(screen.getByText("Work A")).toBeInTheDocument();
    await expect.element(screen.getByText("Work B")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Projects for Org B / Prod" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Beta" }));

    await vi.waitFor(() =>
      expect(collectionUpdates).toEqual([
        {
          accountId: "acc-2",
          collectionId: "col-b",
          projectToggle: {
            projectId: projectB,
            granted: true,
            allProjectIds: [projectA, projectB],
          },
        },
      ]),
    );
  });

  it("installs nono before turning on the sandbox on a host without one", async () => {
    setup();
    const calls: Array<string> = [];
    state.commands.set("install the sandbox", async () => {
      calls.push("install");
      state.server = {
        ...state.server,
        sandbox: {
          ...state.server.sandbox,
          path: "/state/fork/bin/nono",
          version: "0.80.0",
          managed: true,
        },
      };
      return AsyncResult.success(state.server);
    });
    state.commands.set("secrets settings", async (input) => {
      calls.push(`configure ${JSON.stringify(input)}`);
      state.server = { ...state.server, sandbox: { ...state.server.sandbox, enabled: true } };
      return AsyncResult.success(state.server);
    });
    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);

    const toggle = screen.getByRole("switch", { name: "Run secret commands in a sandbox" });
    await userEvent.click(toggle);

    await expect.element(toggle).toBeChecked();
    expect(calls).toEqual(["install", 'configure {"sandbox":true}']);
    await expect
      .element(screen.getByText("nono 0.80.0 at /state/fork/bin/nono (installed by T3)"))
      .toBeInTheDocument();
  });
});
