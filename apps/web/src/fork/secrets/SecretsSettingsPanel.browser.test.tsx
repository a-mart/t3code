// oxlint-disable t3code/no-mock-soup-in-tests -- fork panel is tested against mocked RPC atoms
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ForkSecretsState } from "@t3tools/contracts/fork/secrets";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
    readonly workspaceRoot: string;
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
    {
      id: projectA,
      title: "Alpha",
      workspaceRoot: "/Users/adam/repos/alpha",
      environmentId: envId,
    },
    { id: projectB, title: "Beta", workspaceRoot: "/Users/adam/work/beta", environmentId: envId },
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
    await userEvent.hover(screen.getByRole("menuitemcheckbox", { name: "Beta" }));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
        "/Users/adam/work/beta",
      ),
    );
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

  it("keeps synced collections in view and tucks the rest behind a filterable picker", async () => {
    setup();
    const folder = (index: number) => ({
      id: `col-${index}`,
      organizationId: "org",
      organizationName: "Acme",
      name: `Team ${index}`,
    });
    const available = Array.from({ length: 12 }, (_, index) => folder(index + 1));
    const account = (id: string, label: string, synced: number) => ({
      id,
      label,
      status: "ready" as const,
      email: `${id}@acme.com`,
      serverUrl: null,
      loginCommand: null,
      availableCollections: available,
      selectedCollections: available.slice(0, synced),
      items: [],
      lastSyncedAt: null,
      keepUnlocked: false,
    });
    state.server = { ...state.server, accounts: [account("acc-1", "Work", 2)] };
    state.queried = state.server;
    const saves: Array<unknown> = [];
    state.commands.set("choose Bitwarden collections", async (input) => {
      saves.push(input);
      return AsyncResult.success(state.server);
    });
    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);

    await expect
      .element(screen.getByRole("button", { name: "Projects for Acme / Team 2" }))
      .toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Acme / Team 3", exact: true }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Save and sync" }).query()).toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: "Add collections or folders 10 available" }),
    );
    await userEvent.fill(screen.getByLabelText("Filter collections and folders for Work"), "12");
    expect(screen.getByRole("checkbox", { name: "Acme / Team 3", exact: true }).query()).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Acme / Team 12", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: /Add collections or folders/ }));

    // The unsaved pick stays visible after the picker closes.
    await expect
      .element(screen.getByRole("checkbox", { name: "Acme / Team 12", exact: true }))
      .toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await vi.waitFor(() =>
      expect(saves).toEqual([{ accountId: "acc-1", collectionIds: ["col-1", "col-2", "col-12"] }]),
    );
  });

  it("opens the collection picker for an account with nothing synced", async () => {
    setup();
    const collection = {
      id: "col-a",
      organizationId: "org",
      organizationName: null,
      name: "Infra",
    };
    state.server = {
      ...state.server,
      accounts: [
        {
          id: "acc-1",
          label: "Work",
          status: "ready",
          email: "adam@acme.com",
          serverUrl: null,
          loginCommand: null,
          availableCollections: [collection],
          selectedCollections: [],
          items: [],
          lastSyncedAt: null,
          keepUnlocked: false,
        },
      ],
    };
    state.queried = state.server;
    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);

    await expect
      .element(screen.getByRole("button", { name: "Choose collections or folders 1 available" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("collapses the usage example and the projects that save to Auto", async () => {
    setup();
    const collection = {
      id: "col-a",
      organizationId: "org",
      organizationName: "Acme",
      name: "Infra",
    };
    state.server = {
      ...state.server,
      accounts: [
        {
          id: "acc-1",
          label: "Work",
          status: "ready",
          email: "adam@acme.com",
          serverUrl: null,
          loginCommand: null,
          availableCollections: [collection],
          selectedCollections: [collection],
          items: [],
          lastSyncedAt: null,
          keepUnlocked: false,
        },
      ],
      projectSaveDestinations: { [projectB]: null },
    };
    state.queried = state.server;
    await using screen = await render(<SecretsSettingsPanel environmentId={envId} />);

    expect(screen.getByText(/PGPASSWORD/).query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show example" }));
    await expect.element(screen.getByText(/PGPASSWORD/)).toBeInTheDocument();

    await expect.element(screen.getByLabelText("Save destination for Beta")).toBeInTheDocument();
    expect(screen.getByLabelText("Save destination for Alpha").query()).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Per-project save targets 1 custom · 1 Auto" }),
    );
    await expect.element(screen.getByLabelText("Save destination for Alpha")).toBeInTheDocument();

    await userEvent.hover(screen.getByText("Alpha", { exact: true }));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
        "/Users/adam/repos/alpha",
      ),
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

  it("filters projects in real time inside the project grant menu", async () => {
    setup();
    const infra = { id: "infra", organizationId: "org", organizationName: "Acme", name: "Infra" };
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
          availableCollections: [infra],
          selectedCollections: [infra],
          items: [
            {
              itemId: "db",
              name: "db secret",
              kind: "login",
              username: null,
              collectionIds: ["infra"],
              alias: "DB",
              grant: [],
            },
          ],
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

    await userEvent.click(screen.getByRole("button", { name: /^Acme \/ Infra/ }));
    await userEvent.click(screen.getByRole("button", { name: "Projects that can use db secret" }));

    const filterInput = screen.getByLabelText("Filter projects");
    await expect.element(filterInput).toBeInTheDocument();
    await expect
      .element(screen.getByRole("menuitemcheckbox", { name: "Alpha" }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("menuitemcheckbox", { name: "Beta" }))
      .toBeInTheDocument();

    await userEvent.fill(filterInput, "bet");
    await expect
      .element(screen.getByRole("menuitemcheckbox", { name: "Beta" }))
      .toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: "Alpha" }).query()).toBeNull();

    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Beta" }));
    await vi.waitFor(() =>
      expect(updates).toEqual([{ accountId: "default", itemId: "db", grant: [projectB] }]),
    );

    await userEvent.fill(filterInput, "nonexistent");
    await expect.element(screen.getByText("No projects match.")).toBeInTheDocument();
  });
});
