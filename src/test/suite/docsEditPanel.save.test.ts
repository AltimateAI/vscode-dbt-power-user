import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { Uri, window } from "vscode";
import { parse, stringify } from "yaml";
import { DbtTestService } from "../../services/dbtTestService";
import { DocsEditViewPanel } from "../../webview_provider/docsEditPanel";

describe("the documentation editor's save", () => {
  let root: string;
  let project: {
    projectRoot: Uri;
    getAdapterType: () => string;
    getDBTVersion: () => number[];
    parseUnlessWatcherReports: jest.Mock;
  };
  let panel: DocsEditViewPanel;

  const save = (patchPath: string, overrides: Record<string, unknown> = {}) =>
    (
      panel as unknown as {
        saveDocumentation: (message: unknown, id: string) => Promise<void>;
      }
    ).saveDocumentation(
      {
        name: "orders",
        description: "One row per order.",
        columns: [],
        patchPath,
        ...overrides,
        filePath: path.join(root, "models", "orders.sql"),
      },
      "",
    );

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "docs-save-"));
    mkdirSync(path.join(root, "models"));
    project = {
      projectRoot: Uri.file(root),
      getAdapterType: () => "postgres",
      getDBTVersion: () => [1, 12, 0],
      parseUnlessWatcherReports: jest.fn(),
    };
    panel = Object.create(DocsEditViewPanel.prototype);
    Object.assign(panel, {
      dbtProjectContainer: { findDBTProject: () => project },
      dbtTestService: Object.create(DbtTestService.prototype),
      telemetry: {
        sendTelemetryError: jest.fn(),
        sendTelemetryEvent: jest.fn(),
      },
      terminal: { error: jest.fn(), debug: jest.fn() },
    });
    (window as unknown as { activeTextEditor: unknown }).activeTextEditor = {
      document: { uri: Uri.file(path.join(root, "models", "orders.sql")) },
    };
  });

  afterEach(() => {
    (window as unknown as { activeTextEditor: unknown }).activeTextEditor =
      undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("parses the project unless the watcher reports the new file", async () => {
    await save("models/schema.yml");

    expect(
      readFileSync(path.join(root, "models", "schema.yml"), "utf8"),
    ).toContain("name: orders");
    expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
  });

  it.each(["tests", "data_tests"])(
    "preserves arguments and configuration when saving existing %s",
    async (key) => {
      const patchPath = "models/schema.yml";
      const modelTests = [
        {
          "dbt_utils.expression_is_true": {
            arguments: { expression: "amount >= 0" },
            config: { severity: "warn" },
          },
        },
      ];
      const columnTests = [
        {
          accepted_values: {
            arguments: { values: ["N", "F"], quote: true },
            config: { severity: "warn" },
          },
        },
        {
          relationships: {
            arguments: { to: "ref('languages')", field: "code" },
            config: { where: "is_current" },
          },
        },
      ];
      writeFileSync(
        path.join(root, patchPath),
        stringify({
          version: 2,
          models: [
            {
              name: "orders",
              [key]: modelTests,
              columns: [{ name: "language", [key]: columnTests }],
            },
          ],
        }),
      );

      await save(patchPath, {
        columns: [{ name: "language", description: "Order language." }],
        updatedTests: [
          {
            test_metadata: {
              name: "expression_is_true",
              namespace: "dbt_utils",
              kwargs: { model: "orders", expression: "amount >= 0" },
            },
          },
          {
            column_name: "language",
            test_metadata: {
              name: "accepted_values",
              kwargs: { model: "orders", values: ["N", "F"] },
            },
          },
          {
            column_name: "language",
            test_metadata: {
              name: "relationships",
              kwargs: {
                model: "orders",
                to: "ref('languages')",
                field: "code",
              },
            },
          },
        ],
      });

      const { models } = parse(
        readFileSync(path.join(root, patchPath), "utf8"),
      );
      expect(models[0].description).toBe("One row per order.");
      expect(models[0][key]).toEqual(modelTests);
      expect(models[0].columns[0][key]).toEqual(columnTests);
      expect(models[0].columns[0].description).toBe("Order language.");
      const otherKey = key === "tests" ? "data_tests" : "tests";
      expect(models[0][otherKey]).toBeUndefined();
      expect(models[0].columns[0][otherKey]).toBeUndefined();
    },
  );

  it.each(["tests", "data_tests"])(
    "retains distinct custom tests with shared relationship-like or values-like arguments in %s",
    async (key) => {
      const patchPath = "models/schema.yml";
      const cases = [
        {
          name: "relationships_where",
          args: { to: "ref('customers')", field: "id" },
          variants: [
            { from_condition: "active" },
            { from_condition: "archived" },
          ],
        },
        {
          name: "values_where",
          args: { values: ["N", "F"] },
          variants: [{ condition: "current" }, { condition: "historical" }],
        },
        {
          name: "optional_filter",
          args: { expression: "amount >= 0" },
          variants: [{ condition: "current" }, {}],
        },
      ];
      const definitions = cases.flatMap(({ name, args, variants }) =>
        variants.map((variant, index) => ({
          [`my_package.${name}`]: {
            arguments: { ...args, ...variant },
            config: { severity: index === 0 ? "warn" : "error" },
          },
        })),
      );
      const metadata = (column?: string) =>
        cases.flatMap(({ name, args, variants }) =>
          variants.map((variant) => ({
            ...(column ? { column_name: column } : {}),
            test_metadata: {
              name,
              namespace: "my_package",
              kwargs: {
                model: "orders",
                ...(column ? { column_name: column } : {}),
                ...args,
                ...variant,
              },
            },
          })),
        );
      writeFileSync(
        path.join(root, patchPath),
        stringify(
          {
            version: 2,
            models: [
              {
                name: "orders",
                [key]: definitions,
                columns: [{ name: "language", [key]: definitions }],
              },
            ],
          },
          { aliasDuplicateObjects: false },
        ),
      );

      await save(patchPath, {
        columns: [{ name: "language" }],
        updatedTests: [...metadata(), ...metadata("language")],
      });
      const { models } = parse(
        readFileSync(path.join(root, patchPath), "utf8"),
      );
      expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
      expect(models[0].description).toBe("One row per order.");
      expect(models[0][key]).toEqual(definitions);
      expect(models[0].columns[0][key]).toEqual(definitions);
    },
  );

  it.each([false, true])(
    "retains a flat custom test with optional arguments omitted (reverse=%s)",
    async (reverse) => {
      const patchPath = "models/schema.yml";
      // These flattened kwargs match dbt 1.9.11 manifest output.
      const cases = [
        {
          arguments: { expression: "amount >= 0", condition: "current" },
          configuration: { config: { severity: "warn" } },
        },
        {
          arguments: { expression: "amount >= 0" },
          configuration: { severity: "error", description: "All rows" },
        },
      ];
      if (reverse) {
        cases.reverse();
      }
      const definitions = cases.map(({ arguments: args, configuration }) => ({
        optional_filter: { ...args, ...configuration },
      }));
      const metadata = cases.map(({ arguments: args }) => ({
        test_metadata: {
          name: "optional_filter",
          namespace: null,
          kwargs: { model: "{{ get_where_subquery(ref('orders')) }}", ...args },
        },
      }));
      writeFileSync(
        path.join(root, patchPath),
        stringify({
          models: [{ name: "orders", tests: definitions }],
        }),
      );
      await save(patchPath, { updatedTests: metadata });
      expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
      const { models } = parse(
        readFileSync(path.join(root, patchPath), "utf8"),
      );
      expect(models[0].tests).toEqual(definitions);
    },
  );

  it("does not rewrite new namespaced tests as built-ins", async () => {
    const patchPath = "models/schema.yml";
    writeFileSync(
      path.join(root, patchPath),
      stringify({
        models: [{ name: "orders", columns: [{ name: "language" }] }],
      }),
    );
    await save(patchPath, {
      columns: [{ name: "language" }],
      updatedTests: [
        {
          column_name: "language",
          test_metadata: {
            name: "accepted_values",
            namespace: "my_package",
            kwargs: {
              model: "orders",
              column_name: "language",
              values: ["N"],
              condition: "active",
            },
          },
        },
      ],
    });
    const { models } = parse(readFileSync(path.join(root, patchPath), "utf8"));
    expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
    expect(models[0].columns[0].data_tests).toEqual([
      { "my_package.accepted_values": { values: ["N"], condition: "active" } },
    ]);
  });

  it.each(["tests", "data_tests"])(
    "preserves configuration when a built-in test is edited by its manifest key in %s",
    async (key) => {
      const patchPath = "models/schema.yml";
      const config = {
        arguments: { values: ["N"], quote: false },
        config: { severity: "warn", where: "active" },
      };
      const original = {
        column_name: "language",
        test_metadata: {
          name: "accepted_values",
          kwargs: { model: "orders", column_name: "language", values: ["N"] },
        },
      };
      const testKey = "accepted_values_orders_language_old";
      Object.assign(panel, {
        eventMap: new Map([
          [root, { testMetaMap: new Map([[testKey, original]]) }],
        ]),
      });
      writeFileSync(
        path.join(root, patchPath),
        stringify({
          models: [
            {
              name: "orders",
              columns: [
                { name: "language", [key]: [{ accepted_values: config }] },
              ],
            },
          ],
        }),
      );
      await save(patchPath, {
        columns: [{ name: "language" }],
        updatedTests: [
          {
            ...original,
            key: testKey,
            test_metadata: {
              ...original.test_metadata,
              kwargs: { ...original.test_metadata.kwargs, values: ["F"] },
            },
          },
        ],
      });
      const { models } = parse(
        readFileSync(path.join(root, patchPath), "utf8"),
      );
      expect(project.parseUnlessWatcherReports).toHaveBeenCalledTimes(1);
      expect(models[0].columns[0][key]).toEqual([
        {
          accepted_values: {
            ...config,
            arguments: { ...config.arguments, values: ["F"] },
          },
        },
      ]);
    },
  );

  it("asks for no parse when the save fails", async () => {
    await save("missing-folder/schema.yml");

    expect(window.showErrorMessage).toHaveBeenCalled();
    expect(project.parseUnlessWatcherReports).not.toHaveBeenCalled();
  });
});
