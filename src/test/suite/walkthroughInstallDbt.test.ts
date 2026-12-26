import { afterEach, describe, expect, it } from "@jest/globals";
import { join } from "path";
import {
  isExternallyManagedError,
  resolveVenvPython,
} from "../../commands/pipInstall";

describe("pipInstall.isExternallyManagedError", () => {
  it("detects the canonical pip error", () => {
    expect(
      isExternallyManagedError("error: externally-managed-environment"),
    ).toBe(true);
  });

  it("detects the Homebrew message wording", () => {
    const brew =
      "× This environment is externally managed\n" +
      "╰─> To install Python packages system-wide, try brew install xyz";
    expect(isExternallyManagedError(brew)).toBe(true);
  });

  it("does not match unrelated install failures", () => {
    expect(
      isExternallyManagedError(
        "Could not find a version that satisfies the requirement dbt-core",
      ),
    ).toBe(false);
    expect(isExternallyManagedError("Connection timed out")).toBe(false);
  });
});

describe("pipInstall.resolveVenvPython", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  // Compare against join() (not a literal slash path) so the assertion is
  // host-agnostic: path.join uses the host separator regardless of the mocked
  // process.platform, which only drives the bin vs Scripts branch.
  it("resolves a POSIX venv interpreter", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveVenvPython("/work/.venv")).toBe(
      join("/work/.venv", "bin", "python"),
    );
  });

  it("resolves a Windows venv interpreter", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveVenvPython("/work/.venv")).toBe(
      join("/work/.venv", "Scripts", "python.exe"),
    );
  });
});
