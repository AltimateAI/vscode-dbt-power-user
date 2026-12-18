import { IncomingMessageProps } from "@modules/app/types";
import { panelLogger } from "@modules/logger";
import PreviewFeatureIcon from "@modules/previewFeature/PreviewFeatureIcon";
import {
  Card,
  CardBody,
  CardText,
  CardTitle,
  Form,
  FormGroup,
  Input,
  Label,
  Select,
} from "@uicore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { executeRequestInSync } from "../app/requestExecutor";
import { ManifestPathType } from "./constants";
import classes from "./defer.module.scss";
import { ManifestSelection } from "./ManifestSelection";
import {
  DbtIntegrationMode,
  DbtProject,
  DeferToProductionProps,
} from "./types";

const DefaultDeferState = {
  deferToProduction: false,
  favorState: false,
  manifestPathForDeferral: undefined,
  manifestPathType: undefined,
  projectIntegrations: [],
  dbtCoreIntegrationId: undefined,
};

const DeferToProduction = ({
  initialRoot = "",
}: {
  initialRoot?: string;
}): JSX.Element => {
  const [
    {
      deferToProduction,
      favorState,
      manifestPathForDeferral,
      manifestPathType,
      projectIntegrations,
      dbtCoreIntegrationId,
    },
    setDeferState,
  ] = useState<DeferToProductionProps>(DefaultDeferState);
  const [fetchingRoot, setFetchingRoot] = useState<string>();
  const [dbtProjects, setDbtProjects] = useState<DbtProject[]>([]);
  const selectedRoot = useRef(initialRoot);
  const loadRequestId = useRef(0);
  const [dbtProjectRoot, setDbtProjectRoot] = useState("");
  const fetchingProjectIntegrations = fetchingRoot === dbtProjectRoot;
  const [dbtIntegrationMode, setDbtIntegrationMode] = useState(
    DbtIntegrationMode.CORE,
  );
  const [showProjectDropdown, setShowProjectDropdown] = useState(true);

  const updateDeferState = (args: {
    config: DeferToProductionProps;
    projectPath: string;
    dbtIntegrationMode: DbtIntegrationMode;
  }) => {
    if (
      args.projectPath === selectedRoot.current &&
      args.config?.manifestPathType === ManifestPathType.REMOTE &&
      !args.config.projectIntegrations
    ) {
      setDeferState((previous) => ({
        ...args.config,
        projectIntegrations: previous.projectIntegrations,
      }));
    } else {
      setDeferState(args.config || DefaultDeferState);
    }
    selectedRoot.current = args.projectPath;
    setDbtProjectRoot(args.projectPath);
    setDbtIntegrationMode(args.dbtIntegrationMode);
  };

  const onMesssage = useCallback(
    (event: MessageEvent<IncomingMessageProps>) => {
      const { command, args } = event.data;
      if (command !== "renderDeferConfig") {
        return;
      }
      const payload = (args.body ?? args) as Parameters<
        typeof updateDeferState
      >[0];
      const followEditor = args.body && !initialRoot;
      if (followEditor || payload.projectPath === selectedRoot.current) {
        loadRequestId.current++;
        updateDeferState(payload);
        if (
          payload.config &&
          payload.projectPath === dbtProjectRoot &&
          !(payload.config.projectIntegrations ?? projectIntegrations)
            ?.length &&
          !fetchingProjectIntegrations
        ) {
          handleRemoteManifestIntegration(payload.config).catch((err) =>
            panelLogger.error("Error fetching project integrations", err),
          );
        }
      }
    },
    [
      initialRoot,
      dbtProjectRoot,
      projectIntegrations,
      fetchingProjectIntegrations,
    ],
  );

  useEffect(() => {
    window.addEventListener("message", onMesssage);
    return () => {
      window.removeEventListener("message", onMesssage);
    };
  }, [onMesssage]);

  const handleRemoteManifestIntegration = async (
    config: DeferToProductionProps,
  ) => {
    if (config.manifestPathType === ManifestPathType.REMOTE) {
      await setProjectIntegrations(false, true);
    }
  };

  const loadProjects = async () => {
    const projects = await executeRequestInSync("getProjects", {});
    const localProjects = projects as DbtProject[];
    if (
      localProjects.length === 1 &&
      (!initialRoot || localProjects[0].projectRoot === initialRoot)
    ) {
      setDbtProjectRoot(localProjects[0].projectRoot);
      setShowProjectDropdown(false);
    } else {
      setDbtProjects(localProjects);
    }
  };

  const loadDeferConfig = async () => {
    const requestId = ++loadRequestId.current;
    const response = (await executeRequestInSync("getDeferToProductionConfig", {
      projectRoot: dbtProjectRoot || initialRoot,
    })) as {
      config: DeferToProductionProps;
      projectPath: string;
      dbtIntegrationMode: DbtIntegrationMode;
    };
    if (requestId !== loadRequestId.current) {
      return;
    }
    updateDeferState(response);
    if (response.config) {
      await handleRemoteManifestIntegration(response.config);
    }
  };

  useEffect(() => {
    loadProjects().catch(() => {
      return;
    });
  }, []);

  useEffect(() => {
    loadDeferConfig().catch(() => {
      return;
    });
  }, [dbtProjectRoot]);

  const updateDeferAndFavorState = ({
    key,
    value,
  }: {
    key: string;
    value: boolean;
  }) => {
    setDeferState((prevState) => ({ ...prevState, [key]: value }));
  };

  const handleStateChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const { checked, name } = event.target;
    panelLogger.log("dbtProjectRoot", dbtProjectRoot);
    const response = await executeRequestInSync("updateDeferConfig", {
      config: [
        {
          key: name,
          value: checked,
          isPreviewFeature: true,
        },
      ],
      projectRoot: dbtProjectRoot,
    });
    if (
      selectedRoot.current === dbtProjectRoot &&
      (response as { updated: boolean }).updated
    ) {
      updateDeferAndFavorState({ key: name, value: checked });
    }
  };

  const setProjectIntegrations = async (
    clearCache?: boolean,
    onlyIfMissing = false,
  ) => {
    const root = selectedRoot.current;
    setFetchingRoot(root);
    const response = await executeRequestInSync("fetchProjectIntegrations", {
      clearCache,
    }).finally(() =>
      setFetchingRoot((current) => (current === root ? undefined : current)),
    );
    if (!Array.isArray(response) || root !== selectedRoot.current) {
      return;
    }
    setDeferState((prevState) => {
      if (
        onlyIfMissing &&
        (prevState.manifestPathType !== ManifestPathType.REMOTE ||
          prevState.projectIntegrations?.length)
      ) {
        return prevState;
      }
      return {
        ...prevState,
        projectIntegrations: response.map(
          (item: { name: string; id: number }) => ({
            label: item.name,
            value: item.id,
          }),
        ),
        manifestPathType: ManifestPathType.REMOTE,
      };
    });
  };

  const handleProjectSelect = (selectedOption: {
    label: string;
    value: string;
  }) => {
    loadRequestId.current++;
    selectedRoot.current = selectedOption.value;
    setDbtProjectRoot(selectedOption.value);
    setDeferState(DefaultDeferState);
  };

  const selectedProject = useMemo(() => {
    const project = dbtProjects.find((p) => p.projectRoot === dbtProjectRoot);
    if (!project) {
      return;
    }

    return {
      label: `${project.projectName} (${project.projectRoot})`,
      value: project.projectRoot,
    };
  }, [dbtProjects, dbtProjectRoot]);

  return (
    <Card className={classes.insightsCard}>
      <CardTitle className={classes.cardTitle} tag="h5">
        Defer to production <PreviewFeatureIcon />
      </CardTitle>
      <CardBody>
        <CardText>
          Save costs and time by only running a subset of models without
          building upstream models (
          <a
            href="https://docs.getdbt.com/reference/node-selection/defer"
            target="_blank"
            rel="noopener noreferrer"
          >
            more info
          </a>
          ).
        </CardText>
        <Form>
          {showProjectDropdown && (
            <Label className={classes.projectSelect}>
              Select dbt project
              <Select
                options={dbtProjects.map((d) => {
                  return {
                    label: `${d.projectName} (${d.projectRoot})`,
                    value: d.projectRoot,
                  };
                })}
                defaultValue={selectedProject}
                value={selectedProject}
                onChange={(newValue) =>
                  handleProjectSelect(
                    newValue as { label: string; value: string },
                  )
                }
                placeholder="Select Project"
              />
            </Label>
          )}
          {dbtProjectRoot && (
            <>
              <FormGroup switch className={classes.formSwitch}>
                <Label>
                  Enable defer to production
                  <Input
                    type="switch"
                    onChange={handleStateChange}
                    name="deferToProduction"
                    checked={deferToProduction}
                  />
                </Label>
              </FormGroup>
              {dbtIntegrationMode !== DbtIntegrationMode.CLOUD ? (
                <>
                  <ManifestSelection
                    fetchingProjectIntegrations={fetchingProjectIntegrations}
                    dbtProjectRoot={dbtProjectRoot}
                    manifestPathForDeferral={manifestPathForDeferral}
                    manifestPathType={manifestPathType}
                    projectIntegrations={projectIntegrations}
                    dbtCoreIntegrationId={dbtCoreIntegrationId}
                    setDeferState={setDeferState}
                    setProjectIntegrations={setProjectIntegrations}
                  />
                </>
              ) : null}
              <FormGroup switch className={classes.formSwitch}>
                <Label>
                  Favor-state
                  <Input
                    type="switch"
                    onChange={handleStateChange}
                    checked={favorState}
                    name="favorState"
                  />
                </Label>
              </FormGroup>
            </>
          )}
        </Form>
      </CardBody>
    </Card>
  );
};

export default DeferToProduction;
