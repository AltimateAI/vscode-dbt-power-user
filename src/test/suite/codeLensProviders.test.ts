import { describe, expect, it } from "@jest/globals";
import { CodeLensProviders } from "../../code_lens_provider";
import { CteCodeLensProvider } from "../../code_lens_provider/cteCodeLensProvider";
import { SourceModelCreationCodeLensProvider } from "../../code_lens_provider/sourceModelCreationCodeLensProvider";
import { SqlActionsCodeLensProvider } from "../../code_lens_provider/sqlActionsCodeLensProvider";
import { VirtualSqlCodeLensProvider } from "../../code_lens_provider/virtualSqlCodeLensProvider";
import { DBTProjectContainer } from "../../dbt_client/dbtProjectContainer";

describe("CodeLensProviders", () => {
  it("disposes the CTE code lens provider, releasing its settings listener", () => {
    const provider = (): { dispose: jest.Mock } => ({ dispose: jest.fn() });
    const cteCodeLensProvider = provider();
    const sqlActionsCodeLensProvider = provider();
    const virtualSqlCodeLensProvider = provider();
    const dbtProjectContainer = {
      onDBTProjectsInitialization: jest.fn(),
    };

    new CodeLensProviders(
      dbtProjectContainer as unknown as DBTProjectContainer,
      provider() as unknown as SourceModelCreationCodeLensProvider,
      virtualSqlCodeLensProvider as unknown as VirtualSqlCodeLensProvider,
      cteCodeLensProvider as unknown as CteCodeLensProvider,
      sqlActionsCodeLensProvider as unknown as SqlActionsCodeLensProvider,
    ).dispose();

    expect(cteCodeLensProvider.dispose).toHaveBeenCalledTimes(1);
    expect(sqlActionsCodeLensProvider.dispose).toHaveBeenCalledTimes(1);
    expect(virtualSqlCodeLensProvider.dispose).toHaveBeenCalledTimes(1);
  });
});
