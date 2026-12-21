import { it } from "@jest/globals";
import { env, Memento, Uri, window } from "vscode";
import { AltimateRequest } from "../../altimate";
import {
  DIPPR_NOTICE_EVENTS,
  noteAltimateCredentialsChanged,
  showDipprMigrationNotice,
} from "../../services/dipprMigrationNotice";
import { TelemetryService } from "../../telemetry";

describe("Dippr migration notice", () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  let request: AltimateRequest;
  let state: Memento;
  let stored: Map<string, unknown>;
  let info: Record<string, unknown>;
  let user: unknown;
  let telemetry: TelemetryService;
  const show = window.showInformationMessage as jest.Mock;
  const send = () => telemetry.sendTelemetryEvent as jest.Mock;
  const events = () => send().mock.calls;
  const {
    shown: SHOWN,
    answered: ANSWERED,
    skipped: SKIPPED,
  } = DIPPR_NOTICE_EVENTS;
  // Every event in every test carries only fixed names and booleans.
  const allowedProperties: Record<string, string[]> = {
    notice: ["offered", "moved"],
    migrationStatus: ["not_started", "running", "failed", "migrated"],
    isOwner: ["true", "false"],
    answer: ["migrate", "viewWorkspaces", "notNow", "closed"],
    accountChanged: ["true", "false"],
    reason: [
      "noTenant",
      "tenantInfoUnreadable",
      "offerOff",
      "alreadyDismissed",
      "movedSeen",
      "noFrontendUrl",
      "roleUnreadable",
      "accountChanged",
      "error",
    ],
  };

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
    telemetry = {
      sendTelemetryEvent: jest.fn(),
    } as unknown as TelemetryService;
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
    for (const [event, properties] of events()) {
      expect(Object.values(DIPPR_NOTICE_EVENTS)).toContain(event);
      for (const [key, value] of Object.entries(
        properties as Record<string, string>,
      )) {
        expect(allowedProperties[key] ?? []).toContain(value);
      }
    }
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
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).not.toHaveBeenCalled();
      expect(request.fetch).not.toHaveBeenCalledWith("users/me");
    },
  );

  it.each([undefined, "off"])(
    "still shows the moved notice when migration is %s",
    async (offer) => {
      info.dipprMigration = offer;
      info.dipprMigrationStatus = "migrated";
      await showDipprMigrationNotice(request, state, telemetry);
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
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it.each(["not_started", "running", "failed"])(
    "offers Migrate to Owner with status %s",
    async (status) => {
      info.dipprMigrationStatus = status;
      show.mockResolvedValue("Migrate");
      await showDipprMigrationNotice(request, state, telemetry);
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
      await showDipprMigrationNotice(request, state, telemetry);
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
    await showDipprMigrationNotice(request, state, telemetry);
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
      await showDipprMigrationNotice(request, state, telemetry);
      expect(state.update).toHaveBeenCalledWith(
        `dipprMigrationDismissed:https://api.myaltimate.com|tenant|${status}`,
        2 * week,
      );
      show.mockClear();
      jest.mocked(Date.now).mockReturnValue(3 * week - 1);
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).not.toHaveBeenCalled();
      jest.mocked(Date.now).mockReturnValue(3 * week);
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).toHaveBeenCalledTimes(1);
    },
  );

  it("dismissing the offer does not hide a later state", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state, telemetry);
    for (const status of ["running", "failed", "migrated"]) {
      show.mockClear();
      info.dipprMigrationStatus = status;
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).toHaveBeenCalledTimes(1);
    }
  });

  it.each([undefined, "Not now", "View Dippr workspaces"])(
    "shows the moved notice once, then never again (answer %s)",
    async (answer) => {
      info.dipprMigrationStatus = "migrated";
      show.mockResolvedValue(answer);
      await showDipprMigrationNotice(request, state, telemetry);
      expect(
        stored.get(
          "dipprMigrationDismissed:https://api.myaltimate.com|tenant|migrated",
        ),
      ).toBe(2 * week);
      show.mockClear();
      jest.mocked(Date.now).mockReturnValue(10 * week);
      await showDipprMigrationNotice(request, state, telemetry);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it("cancels Migrate when the account changes while the prompt is open", async () => {
    show.mockImplementation(async () => {
      noteAltimateCredentialsChanged();
      return "Migrate";
    });
    await showDipprMigrationNotice(request, state, telemetry);
    expect(show).toHaveBeenCalledTimes(1);
    expect(env.openExternal).not.toHaveBeenCalled();
  });

  it("cancels Not now when the account changes while the prompt is open", async () => {
    show.mockImplementation(async () => {
      noteAltimateCredentialsChanged();
      return "Not now";
    });
    await showDipprMigrationNotice(request, state, telemetry);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("keeps Migrate when the account is unchanged", async () => {
    show.mockResolvedValue("Migrate");
    noteAltimateCredentialsChanged();
    await showDipprMigrationNotice(request, state, telemetry);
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
      await showDipprMigrationNotice(request, state, telemetry);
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
    await showDipprMigrationNotice(request, state, telemetry);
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
      await showDipprMigrationNotice(request, state, telemetry);
      expect(request.fetch).toHaveBeenCalledWith("users/me");
      expect(show).not.toHaveBeenCalled();
    },
  );

  it("shows nothing and asks nothing when no instance is signed in", async () => {
    (request.getInstanceName as jest.Mock).mockReturnValue(undefined);
    await showDipprMigrationNotice(request, state, telemetry);
    expect(request.fetch).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("keeps dismissals separate per API URL", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state, telemetry);
    show.mockClear();
    (request.getAltimateUrl as jest.Mock).mockReturnValue(
      "https://api.enterprise.example.test",
    );
    await showDipprMigrationNotice(request, state, telemetry);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("keeps dismissals separate per tenant", async () => {
    show.mockResolvedValue("Not now");
    await showDipprMigrationNotice(request, state, telemetry);
    show.mockClear();
    (request.getInstanceName as jest.Mock).mockReturnValue("other-tenant");
    await showDipprMigrationNotice(request, state, telemetry);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("ignores a failed tenant-info fetch", async () => {
    (request.fetch as jest.Mock).mockRejectedValue(new Error("offline"));
    await expect(
      showDipprMigrationNotice(request, state, telemetry),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("skips the notice when users/me fails", async () => {
    (request.fetch as jest.Mock)
      .mockResolvedValueOnce(info)
      .mockRejectedValueOnce(new Error("offline"));
    await expect(
      showDipprMigrationNotice(request, state, telemetry),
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
      showDipprMigrationNotice(request, state, telemetry),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("ignores a malformed response", async () => {
    (request.fetch as jest.Mock).mockResolvedValue(null);
    await expect(
      showDipprMigrationNotice(request, state, telemetry),
    ).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("does not persist closing the prompt", async () => {
    await showDipprMigrationNotice(request, state, telemetry);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("swallows storage failures", async () => {
    show.mockResolvedValue("Not now");
    (state.update as jest.Mock).mockRejectedValue(
      new Error("storage unavailable"),
    );
    await expect(
      showDipprMigrationNotice(request, state, telemetry),
    ).resolves.toBeUndefined();
  });
  describe("telemetry", () => {
    const run = () => showDipprMigrationNotice(request, state, telemetry);
    const reset = () => {
      send().mockClear();
      show.mockClear();
    };

    it.each(["not_started", "running", "failed"])(
      "offered to an Owner with status %s: shown and answered",
      async (status) => {
        info.dipprMigrationStatus = status;
        await run();
        const properties = {
          notice: "offered",
          migrationStatus: status,
          isOwner: "true",
        };
        expect(events()).toEqual([
          [SHOWN, properties],
          [
            ANSWERED,
            { ...properties, answer: "closed", accountChanged: "false" },
          ],
        ]);
      },
    );

    it.each(["Admin", "User", "Owner (Read Only)", "owner"])(
      "offered to non-Owner %s: isOwner false",
      async (role) => {
        user = { role_title: role };
        await run();
        const properties = {
          notice: "offered",
          migrationStatus: "not_started",
          isOwner: "false",
        };
        expect(events()).toEqual([
          [SHOWN, properties],
          [
            ANSWERED,
            { ...properties, answer: "closed", accountChanged: "false" },
          ],
        ]);
      },
    );

    it.each(["offered", "off", undefined])(
      "moved with the offer %s: shown, no Owner property",
      async (offer) => {
        info.dipprMigration = offer;
        info.dipprMigrationStatus = "migrated";
        await run();
        const properties = { notice: "moved", migrationStatus: "migrated" };
        expect(events()).toEqual([
          [SHOWN, properties],
          [
            ANSWERED,
            { ...properties, answer: "closed", accountChanged: "false" },
          ],
        ]);
      },
    );

    it.each(
      ["not_started", "running", "failed"].flatMap((status) =>
        [undefined, "off", true, "invalid"].map((offer) => [offer, status]),
      ),
    )(
      "offer %s before the move (status %s): offerOff",
      async (offer, status) => {
        info.dipprMigration = offer;
        info.dipprMigrationStatus = status;
        await run();
        expect(events()).toEqual([
          [SKIPPED, { reason: "offerOff", migrationStatus: status }],
        ]);
      },
    );

    it.each([undefined, null, 42, {}, "invalid"])(
      "status %j: tenantInfoUnreadable",
      async (status) => {
        info.dipprMigrationStatus = status;
        await run();
        expect(events()).toEqual([
          [SKIPPED, { reason: "tenantInfoUnreadable" }],
        ]);
      },
    );

    it("a null tenant-info: tenantInfoUnreadable", async () => {
      (request.fetch as jest.Mock).mockResolvedValue(null);
      await run();
      expect(events()).toEqual([[SKIPPED, { reason: "tenantInfoUnreadable" }]]);
    });

    it.each([
      ["not_started", "Migrate", "migrate"],
      ["not_started", "Not now", "notNow"],
      ["not_started", undefined, "closed"],
      ["migrated", "View Dippr workspaces", "viewWorkspaces"],
      ["migrated", "Not now", "notNow"],
      ["migrated", undefined, "closed"],
    ])("status %s, answer %s: sent as %s", async (status, choice, answer) => {
      info.dipprMigrationStatus = status;
      show.mockResolvedValue(choice);
      await run();
      const migrated = status === "migrated";
      expect(events()[1]).toEqual([
        ANSWERED,
        {
          notice: migrated ? "moved" : "offered",
          migrationStatus: status,
          ...(migrated ? {} : { isOwner: "true" }),
          answer,
          accountChanged: "false",
        },
      ]);
    });

    it.each([
      ["Migrate", "migrate"],
      ["Not now", "notNow"],
    ])(
      "an answer %s dropped by an account change is sent with accountChanged",
      async (choice, answer) => {
        show.mockImplementation(async () => {
          noteAltimateCredentialsChanged();
          return choice;
        });
        await run();
        expect(events()[1]).toEqual([
          ANSWERED,
          {
            notice: "offered",
            migrationStatus: "not_started",
            isOwner: "true",
            answer,
            accountChanged: "true",
          },
        ]);
        expect(env.openExternal).not.toHaveBeenCalled();
        expect(state.update).not.toHaveBeenCalled();
      },
    );

    it("no signed-in instance: noTenant", async () => {
      (request.getInstanceName as jest.Mock).mockReturnValue(undefined);
      await run();
      expect(events()).toEqual([[SKIPPED, { reason: "noTenant" }]]);
    });

    it.each([null, "javascript:alert(1)", "http://tenant.example.test"])(
      "frontend URL %j: noFrontendUrl",
      async (frontendUrl) => {
        info.frontendUrl = frontendUrl;
        await run();
        expect(events()).toEqual([
          [
            SKIPPED,
            { reason: "noFrontendUrl", migrationStatus: "not_started" },
          ],
        ]);
      },
    );

    it("Not now inside seven days: alreadyDismissed", async () => {
      show.mockResolvedValue("Not now");
      await run();
      reset();
      await run();
      expect(events()).toEqual([
        [
          SKIPPED,
          { reason: "alreadyDismissed", migrationStatus: "not_started" },
        ],
      ]);
    });

    it("the moved notice already seen: movedSeen", async () => {
      info.dipprMigrationStatus = "migrated";
      await run();
      reset();
      await run();
      expect(events()).toEqual([
        [SKIPPED, { reason: "movedSeen", migrationStatus: "migrated" }],
      ]);
    });

    it("users/me without a readable role: roleUnreadable", async () => {
      user = { role_title: null };
      await run();
      expect(events()).toEqual([
        [SKIPPED, { reason: "roleUnreadable", migrationStatus: "not_started" }],
      ]);
    });

    it.each([
      ["auth/tenant-info", { reason: "accountChanged" }],
      [
        "users/me",
        { reason: "accountChanged", migrationStatus: "not_started" },
      ],
    ])(
      "an account change during %s: accountChanged",
      async (changedDuring, expected) => {
        const fetch = request.fetch as jest.Mock;
        const original = fetch.getMockImplementation()!;
        fetch.mockImplementation(async (endpoint: string, init?: unknown) => {
          const result = await original(endpoint, init);
          if (endpoint === changedDuring) {
            noteAltimateCredentialsChanged();
          }
          return result;
        });
        await run();
        expect(events()).toEqual([[SKIPPED, expected]]);
      },
    );

    it("a failed tenant-info request: error", async () => {
      (request.fetch as jest.Mock).mockRejectedValue(
        new Error("offline tenant https://tenant.app.myaltimate.com/"),
      );
      await run();
      expect(events()).toEqual([[SKIPPED, { reason: "error" }]]);
    });

    it("a failed users/me request: error with the status", async () => {
      (request.fetch as jest.Mock)
        .mockResolvedValueOnce(info)
        .mockRejectedValueOnce(new Error("offline"));
      await run();
      expect(events()).toEqual([
        [SKIPPED, { reason: "error", migrationStatus: "not_started" }],
      ]);
    });

    it("a failed storage write before the moved notice: error", async () => {
      info.dipprMigrationStatus = "migrated";
      (state.update as jest.Mock).mockRejectedValue(
        new Error("storage unavailable"),
      );
      await run();
      expect(show).not.toHaveBeenCalled();
      expect(events()).toEqual([
        [SKIPPED, { reason: "error", migrationStatus: "migrated" }],
      ]);
    });

    it("a failure after the notice is shown sends no skip", async () => {
      show.mockResolvedValue("Migrate");
      (env.openExternal as jest.Mock).mockRejectedValue(
        new Error("no browser"),
      );
      await run();
      expect(events().map(([event]) => event)).toEqual([SHOWN, ANSWERED]);
    });

    it("a telemetry failure never changes the notice", async () => {
      send().mockImplementation(() => {
        throw new Error("telemetry down");
      });
      show.mockResolvedValue("Migrate");
      await expect(run()).resolves.toBeUndefined();
      expect(show).toHaveBeenCalledTimes(1);
      expect((env.openExternal as jest.Mock).mock.calls[0][0].toString()).toBe(
        "https://tenant.app.myaltimate.com/settings/migrate-to-dippr",
      );

      info.dipprMigrationStatus = "running";
      show.mockResolvedValue("Not now");
      await run();
      expect(show).toHaveBeenCalledTimes(2);
      expect(state.update).toHaveBeenCalledWith(
        "dipprMigrationDismissed:https://api.myaltimate.com|tenant|running",
        2 * week,
      );

      (request.fetch as jest.Mock).mockRejectedValue(new Error("offline"));
      await expect(run()).resolves.toBeUndefined();
    });

    it("no property value carries the URL, tenant, role or error text", async () => {
      (request.fetch as jest.Mock).mockRejectedValueOnce(new Error("offline"));
      await run();
      for (const role of ["Owner", "Admin"]) {
        for (const status of ["not_started", "migrated"]) {
          stored.clear();
          user = { role_title: role };
          info.dipprMigrationStatus = status;
          show.mockResolvedValue(
            status === "migrated" ? "View Dippr workspaces" : "Migrate",
          );
          await run();
        }
      }
      expect(events().length).toBeGreaterThan(4);
      const values = events().flatMap(([, properties]) =>
        Object.values(properties as Record<string, string>),
      );
      for (const forbidden of [
        "tenant",
        "myaltimate",
        "https",
        "offline",
        "Admin",
        "Owner",
      ]) {
        for (const value of values) {
          expect(String(value)).not.toContain(forbidden);
        }
      }
    });
  });
});
