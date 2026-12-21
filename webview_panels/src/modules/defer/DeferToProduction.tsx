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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { executeRequestInSync } from "../app/requestExecutor";
import { ManifestPathType } from "./constants";
import classes from "./defer.module.scss";
import { ManifestSelection } from "./ManifestSelection";
import {
  DbtIntegrationMode,
  DbtProject,
  DeferToProductionProps,
} from "./types";

interface DeferConfigPayload {
  config: DeferToProductionProps;
  projectPath: string;
  dbtIntegrationMode: DbtIntegrationMode;
}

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

  const setProjectIntegrations = useCallback(
    async (clearCache?: boolean, onlyIfMissing = false) => {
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
    },
    [],
  );

  const integrations = useRef({
    dbtProjectRoot,
    projectIntegrations,
    fetchingRoot,
  });
  useLayoutEffect(() => {
    integrations.current = {
      dbtProjectRoot,
      projectIntegrations,
      fetchingRoot,
    };
  }, [dbtProjectRoot, projectIntegrations, fetchingRoot]);

  const updateDeferState = useCallback(
    (args: DeferConfigPayload) => {
      const sameProject = args.projectPath === selectedRoot.current;
      if (
        sameProject &&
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

      const current = integrations.current;
      const choices =
        args.config?.projectIntegrations ??
        (current.dbtProjectRoot === args.projectPath
          ? current.projectIntegrations
          : undefined);
      if (
        args.config?.manifestPathType === ManifestPathType.REMOTE &&
        !choices?.length &&
        current.fetchingRoot !== args.projectPath
      ) {
        setProjectIntegrations(false, true).catch((err) =>
          panelLogger.error("Error fetching project integrations", err),
        );
      }
    },
    [setProjectIntegrations],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent<IncomingMessageProps>) => {
      if (event.data?.command !== "renderDeferConfig" || !event.data.args) {
        return;
      }
      const { args } = event.data;
      const payload = (args.body ?? args) as DeferConfigPayload;
      const followEditor = args.body && !initialRoot;
      if (followEditor || payload.projectPath === selectedRoot.current) {
        loadRequestId.current++;
        updateDeferState(payload);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [initialRoot, updateDeferState]);

  const loadDeferConfig = useCallback(
    async (projectRoot: string) => {
      const requestId = ++loadRequestId.current;
      const response = await executeRequestInSync(
        "getDeferToProductionConfig",
        { projectRoot },
      );
      if (requestId === loadRequestId.current) {
        updateDeferState(response as DeferConfigPayload);
      }
    },
    [updateDeferState],
  );

  useEffect(() => {
    let active = true;
    const loadProjects = async () => {
      const projects = (await executeRequestInSync("getProjects", {}).catch(
        () => [],
      )) as DbtProject[];
      if (!active) {
        return;
      }
      let root = initialRoot;
      if (
        projects.length === 1 &&
        (!root || projects[0].projectRoot === root)
      ) {
        root = projects[0].projectRoot;
        setShowProjectDropdown(false);
      } else {
        setDbtProjects(projects);
      }
      if (!loadRequestId.current) {
        await loadDeferConfig(root);
      }
    };
    loadProjects().catch(() => {
      return;
    });
    return () => {
      active = false;
    };
  }, [initialRoot, loadDeferConfig]);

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

  const handleProjectSelect = (selectedOption: {
    label: string;
    value: string;
  }) => {
    selectedRoot.current = selectedOption.value;
    setDbtProjectRoot(selectedOption.value);
    setDeferState(DefaultDeferState);
    loadDeferConfig(selectedOption.value).catch(() => {
      return;
    });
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
