import { RefreshIcon } from "@assets/icons";
import { panelLogger } from "@modules/logger";
import {
  FormGroup,
  IconButton,
  Input,
  Label,
  Select,
  Spinner,
  Stack,
} from "@uicore";
import {
  executeRequestInAsync,
  executeRequestInSync,
} from "../app/requestExecutor";
import { ManifestPathType } from "./constants";
import classes from "./defer.module.scss";
import { ManifestSelectionProps, UpdateDeferConfigResponse } from "./types";

export const ManifestSelection = ({
  projectSelection,
  dbtProjectRoot,
  manifestPathType,
  manifestPathForDeferral,
  projectIntegrations,
  dbtCoreIntegrationId,
  setDeferState,
  setProjectIntegrations,
  fetchingProjectIntegrations,
}: ManifestSelectionProps): JSX.Element => {
  const updateConfigWithManifestPath = async (path: string) => {
    panelLogger.info("updating defer config for manifest path", path);
    const selection = projectSelection.current;
    const response = (await executeRequestInSync("updateDeferConfig", {
      config: [
        {
          key: "manifestPathForDeferral",
          value: path,
          isPreviewFeature: true,
        },
        {
          key: "manifestPathType",
          value: manifestPathType,
        },
      ],
      projectRoot: dbtProjectRoot,
    })) as UpdateDeferConfigResponse;
    if (selection !== projectSelection.current) {
      return;
    }
    if (response.updated) {
      setDeferState((prevState) => ({
        ...prevState,
        deferToProduction: response.deferToProduction,
      }));
    } else {
      setDeferState((prevState) => ({
        ...prevState,
        manifestPathForDeferral,
        manifestPathType,
      }));
    }
  };

  const handleManifestPathTypeChange = async (option: ManifestPathType) => {
    const selection = projectSelection.current;
    let response: UpdateDeferConfigResponse | undefined;
    if (option === ManifestPathType.REMOTE) {
      await setProjectIntegrations();
      if (dbtCoreIntegrationId) {
        response = (await executeRequestInSync("updateDeferConfig", {
          config: [
            {
              key: "manifestPathType",
              value: option,
            },
          ],
          projectRoot: dbtProjectRoot,
        })) as UpdateDeferConfigResponse;
      }
    }
    if (option === ManifestPathType.LOCAL) {
      if (manifestPathForDeferral) {
        response = (await executeRequestInSync("updateDeferConfig", {
          config: [
            {
              key: "manifestPathType",
              value: option,
            },
          ],
          projectRoot: dbtProjectRoot,
        })) as UpdateDeferConfigResponse;
      }
    }
    if (selection !== projectSelection.current) {
      return;
    }
    setDeferState((prevState) => ({
      ...prevState,
      manifestPathType: option,
      deferToProduction:
        response?.deferToProduction ?? prevState.deferToProduction,
    }));
  };

  const handleIntegrationSelect = async (selectedOption: {
    label: string;
    value: number;
  }) => {
    const selection = projectSelection.current;
    await executeRequestInSync("testRemoteManifest", {
      dbtCoreIntegrationId: selectedOption.value,
    });
    executeRequestInAsync("showInformationMessage", {
      infoMessage: `Project integration connected successfully!`,
    });
    const response = (await executeRequestInSync("updateDeferConfig", {
      config: [
        {
          key: "manifestPathType",
          value: manifestPathType,
        },
        {
          key: "dbtCoreIntegrationId",
          value: selectedOption.value,
        },
      ],
      projectRoot: dbtProjectRoot,
    })) as UpdateDeferConfigResponse;
    if (selection !== projectSelection.current) {
      return;
    }
    setDeferState((prevState) => ({
      ...prevState,
      deferToProduction: response.deferToProduction,
      dbtCoreIntegrationId: selectedOption.value,
    }));
  };

  const selectDirectoryForManifest = async () => {
    panelLogger.info("selecting directory for manifest");
    const result = await executeRequestInSync("selectDirectoryForManifest", {});
    panelLogger.info("selected directory for manifest", result);
    const { path } = result as { path: string };
    setDeferState((prevState) => ({
      ...prevState,
      manifestPathForDeferral: path,
    }));

    await updateConfigWithManifestPath(path);
  };

  const handleRefresh = () => setProjectIntegrations(true);

  return (
    <FormGroup check className={classes.pathSelection}>
      <div className={classes.pathSelectionRow}>
        <Label
          check
          for="localManifestPathRadio"
          className={classes.title}
          style={{ whiteSpace: "nowrap" }}
        >
          <Input
            type="radio"
            id="localManifestPathRadio"
            checked={manifestPathType === ManifestPathType.LOCAL}
            onClick={() => handleManifestPathTypeChange(ManifestPathType.LOCAL)}
          />
          Local Path to manifest folder
        </Label>
        {manifestPathType === ManifestPathType.LOCAL && (
          <Input
            id="localManifestPath"
            name="manifestPathForDeferral"
            placeholder=""
            type="text"
            readOnly
            className={classes.pathInput}
            value={manifestPathForDeferral}
            onClick={selectDirectoryForManifest}
            title="Click to select folder"
          />
        )}
      </div>
      <div className={classes.pathSelectionRow}>
        <Label
          check
          for="manifestPathRadio"
          className={classes.title}
          style={{ whiteSpace: "nowrap" }}
          onClick={() => handleManifestPathTypeChange(ManifestPathType.REMOTE)}
        >
          <Input
            type="radio"
            id="manifestPathRadio"
            checked={manifestPathType === ManifestPathType.REMOTE}
          />
          Altimate dbt Integration
        </Label>
        {manifestPathType === ManifestPathType.REMOTE &&
          projectIntegrations && (
            <Stack className="justify-between" style={{ width: "60%" }}>
              <Select
                options={projectIntegrations}
                className={classes.pathInput}
                value={projectIntegrations.find(
                  (i) => i.value === dbtCoreIntegrationId,
                )}
                onChange={(newValue) =>
                  handleIntegrationSelect(
                    newValue as { label: string; value: number },
                  )
                }
              />
              <IconButton
                title="Refetch Project Integrations"
                onClick={handleRefresh}
                className={classes.refreshBtn}
                color="outline"
                disabled={fetchingProjectIntegrations}
              >
                {!fetchingProjectIntegrations ? <RefreshIcon /> : <Spinner />}
              </IconButton>
            </Stack>
          )}
      </div>
    </FormGroup>
  );
};
