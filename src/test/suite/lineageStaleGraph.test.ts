import { describe, expect, it } from "@jest/globals";
import * as path from "path";
import {
  describeWrittenAt,
  locateErrorFile,
  manifestAgeBucket,
  staleGraphBanner,
  StaleGraphInput,
  summarizeDbtError,
} from "../../webview_provider/lineageStaleGraph";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Local time, so the clock in "yesterday at 16:40" holds in any time zone.
const NOW = new Date(2026, 9, 31, 11, 0).getTime();

const MISSING_REF =
  "There is a problem in your dbt project. Compilation failed: Compilation Error in model orders (models/marts/orders.sql)\n  Model 'model.jaffle_shop.orders' (models/marts/orders.sql) depends on a node named 'stg_orderz' which was not found";
const PROFILE =
  "dbt configuration is invalid : Runtime Error\n  Could not find profile named 'jaffle_shop'";

// A POSIX test path as the platform writes it ("\\ws\\..." on Windows).
const native = (posixPath: string) => path.join(posixPath);

describe("staleGraphBanner", () => {
  const input = (
    graphDrawn: boolean,
    blocking: string | undefined,
    readFromDisk: boolean,
  ): StaleGraphInput => ({
    graphDrawn,
    blocking: blocking === undefined ? undefined : { message: blocking },
    manifest: {
      readFromDisk,
      path: "target/manifest.json",
      writtenAt: NOW - 2 * HOUR,
    },
    canReparse: true,
    now: NOW,
  });

  // graph drawn × blocking diagnostic × manifest read from disk.
  it.each([
    [false, undefined, false, undefined],
    [false, undefined, true, undefined],
    [false, MISSING_REF, false, undefined],
    [false, MISSING_REF, true, undefined],
    [true, undefined, false, undefined],
    [true, undefined, true, undefined],
    [true, MISSING_REF, false, "stale-graph-midsession"],
    [true, MISSING_REF, true, "stale-graph-startup"],
  ])(
    "graph %s, error %#, from disk %s: shows %s",
    (graphDrawn, blocking, readFromDisk, expected) => {
      expect(
        staleGraphBanner(input(graphDrawn, blocking, readFromDisk))?.id,
      ).toBe(expected);
    },
  );

  it("dates a mid-session graph by its last parse and names the failing file", () => {
    expect(staleGraphBanner(input(true, MISSING_REF, false))).toEqual({
      id: "stale-graph-midsession",
      severity: "warning",
      age: "last parse 2 hours ago",
      title: "This graph is from the last successful parse, 2 hours ago.",
      detail:
        "Your project has an error in models/marts/orders.sql: Model 'model.jaffle_shop.orders' (models/marts/orders.sql) depends on a node named 'stg_orderz' which was not found",
      dbtMessage:
        "Compilation Error in model orders (models/marts/orders.sql)\n  Model 'model.jaffle_shop.orders' (models/marts/orders.sql) depends on a node named 'stg_orderz' which was not found",
      actions: [
        {
          id: "openFile",
          label: "Open orders.sql",
          args: { path: "models/marts/orders.sql", line: undefined },
        },
        { id: "showProblems", label: "Show all problems" },
        { id: "tryAgain", label: "Try again" },
      ],
    });
  });

  it("names the manifest file at startup and has no file to open for a profile error", () => {
    const banner = staleGraphBanner({
      ...input(true, PROFILE, true),
      manifest: {
        readFromDisk: true,
        path: "target/manifest.json",
        writtenAt: new Date(2026, 9, 30, 16, 40).getTime(),
      },
    });
    expect(banner?.age).toBe("manifest written yesterday at 16:40");
    expect(banner?.title).toBe(
      "This graph is from target/manifest.json, written yesterday at 16:40.",
    );
    expect(banner?.detail).toBe(
      "dbt can't parse the project right now: Could not find profile named 'jaffle_shop'",
    );
    expect(banner?.actions.map((action) => action.id)).toEqual([
      "showProblems",
      "tryAgain",
    ]);
  });

  it("offers another Python with dbt first, and says where it is", () => {
    const noDbt = "dbt not found. Please install dbt to use this extension.";
    const banner = staleGraphBanner({
      ...input(true, noDbt, true),
      pythonWithDbt: {
        path: "/ws/.venv/bin/python",
        environment: ".venv",
        pythonVersion: "3.12",
        dbtVersion: "1.11.2",
      },
    });
    expect(banner?.actions).toEqual([
      { id: "usePython", label: "Use .venv (Python 3.12, dbt 1.11)" },
      { id: "showProblems", label: "Show all problems" },
      { id: "tryAgain", label: "Try again" },
    ]);
    expect(banner?.detail).toBe(
      `dbt can't parse the project right now: ${noDbt} dbt is already installed in /ws/.venv/bin/python.`,
    );
  });

  it("hides Try again while the re-parse command isn't registered", () => {
    const banner = staleGraphBanner({
      ...input(true, MISSING_REF, false),
      canReparse: false,
    });
    expect(banner?.actions.map((action) => action.id)).toEqual([
      "openFile",
      "showProblems",
    ]);
  });

  it("leaves the age out when the manifest can't be dated", () => {
    const base = input(true, MISSING_REF, false);
    const banner = staleGraphBanner({
      ...base,
      manifest: { readFromDisk: false },
    });
    expect(banner?.age).toBeUndefined();
    expect(banner?.title).toBe("This graph is from the last successful parse.");
    const startup = staleGraphBanner({
      ...base,
      manifest: { readFromDisk: true },
    });
    expect(startup?.age).toBeUndefined();
    expect(startup?.title).toBe("This graph is from the manifest on disk.");
  });
});

describe("staleGraphBanner's Open action", () => {
  const base: StaleGraphInput = {
    graphDrawn: true,
    blocking: { message: MISSING_REF },
    manifest: { readFromDisk: false },
    canReparse: false,
    now: NOW,
  };
  const openArgs = (input: StaleGraphInput) =>
    staleGraphBanner(input)?.actions.find((action) => action.id === "openFile")
      ?.args;

  it("names the package when dbt's node isn't the root project's", () => {
    expect(openArgs({ ...base, projectName: "my_project" })).toEqual({
      path: "models/marts/orders.sql",
      line: undefined,
      package: "jaffle_shop",
    });
  });

  it("names no package for the root project's node, or when the project's name is unknown", () => {
    expect(openArgs({ ...base, projectName: "jaffle_shop" })).toEqual({
      path: "models/marts/orders.sql",
      line: undefined,
    });
    expect(openArgs(base)).toEqual({
      path: "models/marts/orders.sql",
      line: undefined,
    });
  });
});

describe("locateErrorFile", () => {
  const packages = [
    { dir: "/ws/dbt_packages/dbt_utils", name: "dbt_utils" },
    { dir: "/ws/dbt_packages/audit-helper-0.9", name: "audit_helper" },
  ];
  const existing =
    (...files: string[]) =>
    (filePath: string) =>
      files.includes(filePath);

  it("opens the root project's file when no package is named", () => {
    expect(
      locateErrorFile(
        "models/x.sql",
        undefined,
        "/ws",
        packages,
        existing(
          native("/ws/models/x.sql"),
          native("/ws/dbt_packages/dbt_utils/models/x.sql"),
        ),
      ),
    ).toBe(native("/ws/models/x.sql"));
  });

  it("opens the named package's file, found by its dbt_project.yml name or its directory", () => {
    const exists = existing(
      native("/ws/models/x.sql"),
      native("/ws/dbt_packages/dbt_utils/models/x.sql"),
      native("/ws/dbt_packages/audit-helper-0.9/models/x.sql"),
    );
    expect(
      locateErrorFile("models/x.sql", "dbt_utils", "/ws", packages, exists),
    ).toBe(native("/ws/dbt_packages/dbt_utils/models/x.sql"));
    expect(
      locateErrorFile("models/x.sql", "audit_helper", "/ws", packages, exists),
    ).toBe(native("/ws/dbt_packages/audit-helper-0.9/models/x.sql"));
    expect(
      locateErrorFile(
        "models/x.sql",
        "dbt_utils",
        "/ws",
        [{ dir: "/ws/dbt_packages/dbt_utils" }],
        exists,
      ),
    ).toBe(native("/ws/dbt_packages/dbt_utils/models/x.sql"));
  });

  it("falls back to the one package that has a file the root project doesn't", () => {
    expect(
      locateErrorFile(
        "models/x.sql",
        undefined,
        "/ws",
        packages,
        existing(native("/ws/dbt_packages/dbt_utils/models/x.sql")),
      ),
    ).toBe(native("/ws/dbt_packages/dbt_utils/models/x.sql"));
  });

  it("can't place a file no package has, or that two packages have", () => {
    expect(
      locateErrorFile("models/x.sql", "dbt_utils", "/ws", packages, existing()),
    ).toBeUndefined();
    expect(
      locateErrorFile(
        "models/x.sql",
        undefined,
        "/ws",
        packages,
        existing(
          native("/ws/dbt_packages/dbt_utils/models/x.sql"),
          native("/ws/dbt_packages/audit-helper-0.9/models/x.sql"),
        ),
      ),
    ).toBeUndefined();
  });

  it("keeps an absolute path as it is", () => {
    expect(
      locateErrorFile("/abs/x.sql", undefined, "/ws", packages, existing()),
    ).toBe("/abs/x.sql");
  });
});

describe("summarizeDbtError", () => {
  it("takes the package from the node dbt names, when it names one", () => {
    expect(summarizeDbtError(MISSING_REF).package).toBe("jaffle_shop");
    expect(
      summarizeDbtError(
        "Compilation Error in macro my_macro (macros/x.sql)\n  'macro.dbt_utils.star' takes no argument 'foo'",
      ).package,
    ).toBe("dbt_utils");
    expect(summarizeDbtError(PROFILE).package).toBeUndefined();
  });

  it.each([
    [
      MISSING_REF,
      "Model 'model.jaffle_shop.orders' (models/marts/orders.sql) depends on a node named 'stg_orderz' which was not found",
      "models/marts/orders.sql",
      undefined,
    ],
    [
      PROFILE,
      "Could not find profile named 'jaffle_shop'",
      undefined,
      undefined,
    ],
    [
      "There is a problem in your dbt project. Compilation failed: Compilation Error in model customers (models/customers.sql)\n  unexpected '}'\n    line 14\n      {{ ref('orders') }}}",
      "unexpected '}'",
      "models/customers.sql",
      14,
    ],
    [
      "dbt_project.yml is invalid : bad indentation of a mapping entry",
      "bad indentation of a mapping entry",
      undefined,
      undefined,
    ],
    ["Python process closed", "Python process closed", undefined, undefined],
  ])("%#: summary, file and line", (raw, summary, file, line) => {
    expect(summarizeDbtError(raw)).toMatchObject({ summary, file, line });
  });

  it("cuts a long last line; the full text stays in the message", () => {
    const long = "x".repeat(300);
    const result = summarizeDbtError(`Runtime Error\n  ${long}`);
    expect(result.summary).toHaveLength(200);
    expect(result.summary.endsWith("…")).toBe(true);
    expect(result.message).toContain(long);
  });
});

describe("describeWrittenAt", () => {
  it.each([
    [NOW - 10 * 1000, "less than a minute ago"],
    [NOW - MINUTE, "1 minute ago"],
    [NOW - 59 * MINUTE, "59 minutes ago"],
    [NOW - HOUR, "1 hour ago"],
    [NOW - 2 * HOUR, "2 hours ago"],
    [new Date(2026, 9, 31, 0, 5).getTime(), "10 hours ago"],
    [new Date(2026, 9, 30, 16, 40).getTime(), "yesterday at 16:40"],
    [new Date(2026, 9, 30, 9, 5).getTime(), "yesterday at 09:05"],
    [new Date(2026, 9, 29, 23, 59).getTime(), "2 days ago"],
    [new Date(2026, 9, 1, 12, 0).getTime(), "30 days ago"],
  ])("%#: written at %d reads %s", (writtenAt, expected) => {
    expect(describeWrittenAt(writtenAt, NOW)).toBe(expected);
  });
});

describe("manifestAgeBucket", () => {
  it.each([
    [undefined, "unknown"],
    [NOW, "<1h"],
    [NOW - 59 * MINUTE, "<1h"],
    [NOW - HOUR, "1h-1d"],
    [NOW - DAY + 1, "1h-1d"],
    [NOW - DAY, "1d-7d"],
    [NOW - 7 * DAY, "7d-30d"],
    [NOW - 30 * DAY, "30d+"],
  ])("%#: written at %p is %s", (writtenAt, expected) => {
    expect(manifestAgeBucket(writtenAt, NOW)).toBe(expected);
  });
});
