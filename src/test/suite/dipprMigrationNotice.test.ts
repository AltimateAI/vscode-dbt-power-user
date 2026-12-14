import { it } from "@jest/globals";
import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../../altimate";
import { showDipprMigrationNotice } from "../../services/dipprMigrationNotice";

describe("Dippr migration notice", () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  let request: AltimateRequest;
  let state: Memento;
  let stored: Map<string, unknown>;
  let info: Record<string, unknown>;
  let user: { role_title?: string };
  const show = window.showInformationMessage as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, "now").mockReturnValue(2 * week);
    show.mockResolvedValue(undefined);
    jest
      .spyOn(Uri, "parse")
      .mockImplementation((value) => ({ toString: () => value }) as Uri);
    (env.openExternal as jest.Mock).mockResolvedValue(true);
    info = {
      dipprMigration: "offered",
      dipprMigrationStatus: "not_started",
      frontendUrl: "https://tenant.app.myaltimate.com/",
    };
    user = { role_title: "Owner" };
    request = {
      fetch: jest.fn(async (endpoint: string) => {
        if (endpoint === "auth/tenant-info") {
          return info;
        }
        if (endpoint === "users/me") {
          return user;
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      }),
      getCurrentUser: jest.fn(),
      getInstanceName: jest.fn().mockReturnValue("tenant"),
      getAltimateUrl: jest.fn().mockReturnValue("https://api.myaltimate.com"),
    } as unknown as AltimateRequest;
    stored = new Map();
    state = {
      get: jest.fn((key: string) => stored.get(key)),
      update: jest.fn(async (key: string, value: unknown) => {
        stored.set(key, value);
      }),
      keys: () => [...stored.keys()],
    } as Memento;
  });

  afterEach(() => {
    expect(request.getCurrentUser).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it.each([undefined, "off"])(
    "shows nothing when migration is %s",
    async (value) => {
      info.dipprMigration = value;
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
      expect(request.fetch).not.toHaveBeenCalledWith("users/me");
    },
  );

  it.each([undefined, "not_started", "running", "failed"])(
    "offers Migrate to Owner with status %s",
    async (status) => {
      info.dipprMigrationStatus = status;
      show.mockResolvedValue("Migrate");
      await showDipprMigrationNotice(request, state);
      expect(request.fetch).toHaveBeenCalledWith("auth/tenant-info", {
        method: "GET",
      });
      expect(request.fetch).toHaveBeenCalledWith("users/me");
      expect(show).toHaveBeenCalledWith(
        "Your Altimate workspace can move to Dippr.",
        "Migrate",
        "Not now",
      );
      expect((env.openExternal as jest.Mock).mock.calls[0][0].toString()).toBe(
        "https://tenant.app.myaltimate.com/settings/migrate-to-dippr",
      );
    },
  );

  it.each(["Admin", "Member", undefined])(
    "asks non-Owner %s to contact Owner",
    async (role) => {
      user.role_title = role;
      await showDipprMigrationNotice(request, state);
      expect(show).toHaveBeenCalledWith(
        "Your Altimate workspace can move to Dippr. Ask your Owner to move this workspace to Dippr.",
        "Not now",
      );
      expect(env.openExternal).not.toHaveBeenCalled();
    },
  );

  it("shows moved notice and opens the workspace listing for any role", async () => {
    info.dipprMigrationStatus = "migrated";
    show.mockResolvedValue("View Dippr workspaces");
    await showDipprMigrationNotice(request, state);
    expect(show).toHaveBeenCalledWith(
      "This workspace has moved to Dippr",
      "View Dippr workspaces",
      "Not now",
    );
    expect(request.fetch).not.toHaveBeenCalledWith("users/me");
    expect((env.openExternal as jest.Mock).mock.calls[0][0].toString()).toBe(
      "https://tenant.app.myaltimate.com/settings/migrate-to-dippr",
    );
  });

  it.each(["not_started", "migrated"])(
    "dismisses %s for exactly seven days",
    async (status) => {
      info.dipprMigrationStatus = status;
      show.mockResolvedValue("Not now");
      await showDipprMigrationNotice(request, state);
      expect(state.update).toHaveBeenCalledWith(
        "dipprMigrationDismissed:https://api.myaltimate.com|tenant",
        2 * week,
      );
      show.mockClear();
      jest.mocked(Date.now).mockReturnValue(3 * week - 1);
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
      jest.mocked(Date.now).mockReturnValue(3 * week);
      await showDipprMigrationNotice(request, state);
      expect(show).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps dismissals separate per tenant", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state);
    show.mockClear();
    (request.getInstanceName as jest.Mock).mockReturnValue("other-tenant");
    await showDipprMigrationNotice(request, state);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("ignores a failed tenant-info fetch", async () => {
    (request.fetch as jest.Mock).mockRejectedValue(new Error("offline"));
    await expect(
      showDipprMigrationNotice(request, state),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("skips the notice when users/me fails", async () => {
    (request.fetch as jest.Mock)
      .mockResolvedValueOnce(info)
      .mockRejectedValueOnce(new Error("offline"));
    await expect(
      showDipprMigrationNotice(request, state),
    ).resolves.toBeUndefined();
    expect(request.fetch).toHaveBeenCalledWith("users/me");
    expect(show).not.toHaveBeenCalled();
    expect(env.openExternal).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
  });

  it.each([
    { dipprMigration: true },
    { dipprMigration: "invalid" },
    { dipprMigrationStatus: null },
    { dipprMigrationStatus: "invalid" },
    { frontendUrl: null },
    { frontendUrl: "invalid" },
    { frontendUrl: "command:invalid" },
  ])("ignores malformed fields %j", async (fields) => {
    Object.assign(info, fields);
    await expect(
      showDipprMigrationNotice(request, state),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("ignores a malformed response", async () => {
    (request.fetch as jest.Mock).mockResolvedValue(null);
    await expect(
      showDipprMigrationNotice(request, state),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("does not persist closing the prompt", async () => {
    await showDipprMigrationNotice(request, state);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("swallows storage failures", async () => {
    show.mockResolvedValue("Not now");
    (state.update as jest.Mock).mockRejectedValue(
      new Error("storage unavailable"),
    );
    await expect(
      showDipprMigrationNotice(request, state),
    ).resolves.toBeUndefined();
  });
});
