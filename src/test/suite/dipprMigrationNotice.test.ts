import { it } from "@jest/globals";
import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../../altimate";
import {
  noteAltimateCredentialsChanged,
  showDipprMigrationNotice,
} from "../../services/dipprMigrationNotice";

describe("Dippr migration notice", () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  let request: AltimateRequest;
  let state: Memento;
  let stored: Map<string, unknown>;
  let info: Record<string, unknown>;
  let user: unknown;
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

  it.each(
    ["not_started", "running", "failed"].flatMap((status) =>
      [undefined, "off", true, "invalid"].map((offer) => [offer, status]),
    ),
  )(
    "shows nothing when migration is %s and status %s",
    async (offer, status) => {
      info.dipprMigration = offer;
      info.dipprMigrationStatus = status;
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
      expect(request.fetch).not.toHaveBeenCalledWith("users/me");
    },
  );

  it.each([undefined, "off"])(
    "still shows the moved notice when migration is %s",
    async (offer) => {
      info.dipprMigration = offer;
      info.dipprMigrationStatus = "migrated";
      await showDipprMigrationNotice(request, state);
      expect(show).toHaveBeenCalledWith(
        "This workspace has moved to Dippr",
        "View Dippr workspaces",
        "Not now",
      );
    },
  );

  it.each([
    undefined,
    "invalid",
    { frontendUrl: "http://tenant.example.test" },
  ])(
    "a moved tenant with the offer off still needs a status and a usable link: %j",
    async (variant) => {
      info.dipprMigration = "off";
      if (typeof variant === "object") {
        info.dipprMigrationStatus = "migrated";
        Object.assign(info, variant);
      } else {
        info.dipprMigrationStatus = variant;
      }
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it.each(["not_started", "running", "failed"])(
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

  it.each(["Admin", "User", "Owner (Read Only)", "owner"])(
    "asks non-Owner %s to contact Owner",
    async (role) => {
      user = { role_title: role };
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

  it.each(["not_started", "running", "failed"])(
    "dismisses %s for exactly seven days",
    async (status) => {
      info.dipprMigrationStatus = status;
      show.mockResolvedValue("Not now");
      await showDipprMigrationNotice(request, state);
      expect(state.update).toHaveBeenCalledWith(
        `dipprMigrationDismissed:https://api.myaltimate.com|tenant|${status}`,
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

  it("dismissing the offer does not hide a later state", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state);
    for (const status of ["running", "failed", "migrated"]) {
      show.mockClear();
      info.dipprMigrationStatus = status;
      await showDipprMigrationNotice(request, state);
      expect(show).toHaveBeenCalledTimes(1);
    }
  });

  it.each([undefined, "Not now", "View Dippr workspaces"])(
    "shows the moved notice once, then never again (answer %s)",
    async (answer) => {
      info.dipprMigrationStatus = "migrated";
      show.mockResolvedValue(answer);
      await showDipprMigrationNotice(request, state);
      expect(
        stored.get(
          "dipprMigrationDismissed:https://api.myaltimate.com|tenant|migrated",
        ),
      ).toBe(2 * week);
      show.mockClear();
      jest.mocked(Date.now).mockReturnValue(10 * week);
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it("cancels Migrate when the account changes while the prompt is open", async () => {
    show.mockImplementation(async () => {
      noteAltimateCredentialsChanged();
      return "Migrate";
    });
    await showDipprMigrationNotice(request, state);
    expect(show).toHaveBeenCalledTimes(1);
    expect(env.openExternal).not.toHaveBeenCalled();
  });

  it("cancels Not now when the account changes while the prompt is open", async () => {
    show.mockImplementation(async () => {
      noteAltimateCredentialsChanged();
      return "Not now";
    });
    await showDipprMigrationNotice(request, state);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("keeps Migrate when the account is unchanged", async () => {
    show.mockResolvedValue("Migrate");
    noteAltimateCredentialsChanged();
    await showDipprMigrationNotice(request, state);
    expect(env.openExternal).toHaveBeenCalledTimes(1);
  });

  it.each(["auth/tenant-info", "users/me"])(
    "shows nothing when the account changes during %s",
    async (changedDuring) => {
      const fetch = request.fetch as jest.Mock;
      const original = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (endpoint: string, init?: unknown) => {
        const result = await original(endpoint, init);
        if (endpoint === changedDuring) {
          noteAltimateCredentialsChanged();
        }
        return result;
      });
      await showDipprMigrationNotice(request, state);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "https://tenant.example.test/app?x=1#frag",
      "https://tenant.example.test/settings/migrate-to-dippr",
    ],
    [
      "  https://tenant.example.test  ",
      "https://tenant.example.test/settings/migrate-to-dippr",
    ],
    [
      "http://localhost:3000/",
      "http://localhost:3000/settings/migrate-to-dippr",
    ],
    [
      "http://127.0.0.1:3000",
      "http://127.0.0.1:3000/settings/migrate-to-dippr",
    ],
  ])("builds the migrate link from %j", async (frontendUrl, expected) => {
    info.frontendUrl = frontendUrl;
    show.mockResolvedValue("Migrate");
    await showDipprMigrationNotice(request, state);
    expect((env.openExternal as jest.Mock).mock.calls[0][0].toString()).toBe(
      expected,
    );
  });

  it.each([
    {},
    [],
    null,
    { role_title: null },
    { role_title: 42 },
    { role_title: {} },
  ])(
    "shows nothing when users/me has no readable role: %j",
    async (payload) => {
      user = payload;
      await showDipprMigrationNotice(request, state);
      expect(request.fetch).toHaveBeenCalledWith("users/me");
      expect(show).not.toHaveBeenCalled();
    },
  );

  it("shows nothing and asks nothing when no instance is signed in", async () => {
    (request.getInstanceName as jest.Mock).mockReturnValue(undefined);
    await showDipprMigrationNotice(request, state);
    expect(request.fetch).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("keeps dismissals separate per API URL", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state);
    show.mockClear();
    (request.getAltimateUrl as jest.Mock).mockReturnValue(
      "https://api.enterprise.example.test",
    );
    await showDipprMigrationNotice(request, state);
    expect(show).toHaveBeenCalledTimes(1);
  });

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
    { dipprMigrationStatus: undefined },
    { dipprMigrationStatus: null },
    { dipprMigrationStatus: "invalid" },
    { frontendUrl: null },
    { frontendUrl: "invalid" },
    { frontendUrl: "command:invalid" },
    { frontendUrl: "javascript:alert(1)" },
    { frontendUrl: "file:///etc/passwd" },
    { frontendUrl: "http://tenant.example.test" },
    { frontendUrl: "https://user:pw@tenant.example.test" },
    { frontendUrl: "https://user@tenant.example.test" },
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
