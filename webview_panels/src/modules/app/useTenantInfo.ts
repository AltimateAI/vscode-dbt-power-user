import { panelLogger } from "@modules/logger";
import { useEffect } from "react";
import { setTenantInfo } from "./appSlice";
import { executeRequestInSync } from "./requestExecutor";
import { AppStateProps } from "./types";
import useAppContext from "./useAppContext";

/**
 * Loads the tenant's info into the app state. Only panels that read
 * `tenantInfo` call this. The extension answers with nothing when no API key
 * is set, and the defaults stay.
 */
const useTenantInfo = (): void => {
  const { dispatch } = useAppContext();

  useEffect(() => {
    executeRequestInSync("fetch", {
      endpoint: "auth/tenant-info",
      fetchArgs: { method: "GET" },
    })
      .then((data) => {
        panelLogger.log("loadTenantInfo", data);
        if (data) {
          dispatch(setTenantInfo(data as AppStateProps["tenantInfo"]));
        }
      })
      .catch((err) =>
        panelLogger.error("error while fetching tenant info", err),
      );
  }, [dispatch]);
};

export default useTenantInfo;
