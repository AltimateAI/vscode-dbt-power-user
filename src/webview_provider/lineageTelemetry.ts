// Classifies the errors the lineage panel shows, for telemetry. The first
// matching rule wins, so the order matters: a packages error raised while dbt
// parses the project is "packages", not "project". dbt names the failing model,
// file and variable in its messages, so the exact dbt phrases come first and
// the profile rule matches whole phrases: a model named `user_profile` or an
// env var named `PACKAGES_ROOT` doesn't decide the kind.
export type LineageErrorKind =
  | "integration"
  | "dbt_broken"
  | "dbt_not_found"
  | "packages"
  | "unclosed_jinja"
  | "env_var"
  | "profile"
  | "missing_reference"
  | "project"
  | "other";

const RULES: [LineageErrorKind, string[]][] = [
  // dbt-integration's own words, before the import error they introduce: that
  // one can be anything.
  ["dbt_broken", ["dbt is installed but could not be imported"]],
  // The bridge, the dbt Cloud CLI or the manifest file, not the user's project.
  [
    "integration",
    [
      "sigkill",
      "sigterm",
      "python process closed",
      "python bridge",
      "session occupied",
      "unable to parse dbt cloud cli response",
      "writablemanifest",
    ],
  ],
  ["env_var", ["env var required"]],
  [
    "missing_reference",
    ["depends on a node named", "depends on a source named", "depends on doc"],
  ],
  [
    "dbt_not_found",
    [
      "dbt not found",
      "command not found",
      "no module named",
      "is not installed",
    ],
  ],
  [
    "packages",
    [
      "packages.yml",
      "dbt deps",
      "failed to read package",
      "dbt_packages",
      "dbt_modules",
    ],
  ],
  [
    "unclosed_jinja",
    [
      "unexpected eof",
      "reached eof",
      "close tag",
      "nested tags",
      "control flow",
      "unclosed",
    ],
  ],
  [
    "profile",
    [
      "profile named",
      "no profile was specified",
      "profiles.yml",
      "does not have a target named",
      "credentials in profile",
      "not specified in profile",
      // dbt Cloud, Databricks and AWS credential lookups.
      "credentials file",
      "development credentials",
      "default credentials",
      "locate credentials",
    ],
  ],
  [
    "project",
    [
      "compilation",
      "parsing error",
      "runtime error",
      "problem in your dbt project",
      "no such file",
      "dbt configuration is invalid",
      "dbt_project.yml is invalid",
    ],
  ],
];

export function classifyLineageError(message: string): LineageErrorKind {
  const text = message.toLowerCase();
  for (const [kind, patterns] of RULES) {
    if (patterns.some((pattern) => text.includes(pattern))) {
      return kind;
    }
  }
  return "other";
}

// The size of a project as a bucket, so the success event can be split by it
// without sending exact counts.
export function nodeCountBucket(count: number): string {
  if (count === 0) {
    return "0";
  }
  if (count < 100) {
    return "1-99";
  }
  if (count < 500) {
    return "100-499";
  }
  if (count < 2000) {
    return "500-1999";
  }
  if (count < 10000) {
    return "2000-9999";
  }
  return "10000+";
}
