/**
 * The dbt Core versions "Install dbt" offers, oldest first, each with the
 * first and last Python 3 minor version it runs on. pip enforces the first
 * one only: it installs dbt 1.8 to 1.11 on Python 3.14, where they then fail
 * to import.
 */
const DBT_CORE_VERSIONS = [
  { version: "1.8", firstPython: 9, lastPython: 13 },
  { version: "1.9", firstPython: 9, lastPython: 13 },
  { version: "1.10", firstPython: 9, lastPython: 13 },
  { version: "1.11", firstPython: 10, lastPython: 13 },
  { version: "1.12", firstPython: 10, lastPython: 14 },
];

export interface DbtCoreVersionsForPython {
  versions: string[];
  /** The Python the list was narrowed for, as `3.14`. */
  python?: string;
  /**
   * Set when no dbt Core version supports this Python yet: the ones the
   * newest dbt Core runs on, as `3.10 to 3.14`. `versions` is that dbt Core.
   */
  supportedPythons?: string;
}

/**
 * The dbt Core versions that run on `pythonVersion` (`3.14.2`). All of them
 * when the version is unknown or older than any of them supports: pip then
 * has the last word.
 */
export function dbtCoreVersionsFor(
  pythonVersion: string | undefined,
): DbtCoreVersionsForPython {
  const minor = Number(/^3\.(\d+)/.exec(pythonVersion ?? "")?.[1]);
  const python = `3.${minor}`;
  const supported = DBT_CORE_VERSIONS.filter(
    ({ firstPython, lastPython }) =>
      minor >= firstPython && minor <= lastPython,
  );
  if (supported.length > 0) {
    const versions = supported.map(({ version }) => version);
    return versions.length < DBT_CORE_VERSIONS.length
      ? { versions, python }
      : { versions };
  }
  const newest = DBT_CORE_VERSIONS[DBT_CORE_VERSIONS.length - 1];
  if (minor > newest.lastPython) {
    return {
      versions: [newest.version],
      python,
      supportedPythons: `3.${newest.firstPython} to 3.${newest.lastPython}`,
    };
  }
  return { versions: DBT_CORE_VERSIONS.map(({ version }) => version) };
}
