"""Checks that no workflow can reach the marketplace tokens without an approved release."""

import glob
import os
import re
import unittest

import yaml

GITHUB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
TOKENS = re.compile(r"secrets(\.|\[['\"])(VSCE_PAT|OVSX_PAT)|secrets: inherit|toJSON\(secrets\)")
GATE = ".github/scripts/release-gate.sh"


def load(path):
    with open(os.path.join(GITHUB, path)) as f:
        return yaml.safe_load(f)


def runs(job):
    return [step.get("run", "") for step in job["steps"]]


class ReleaseWiring(unittest.TestCase):
    def setUp(self):
        self.jobs = load("workflows/ci.yml")["jobs"]
        self.publish = {
            name: job for name, job in self.jobs.items() if TOKENS.search(yaml.dump(job))
        }

    def test_only_the_two_publish_jobs_use_the_tokens(self):
        self.assertEqual(
            set(self.publish),
            {"release-vsstudio-marketplace", "release-openvsx-marketplace"},
        )
        for path in glob.glob(os.path.join(GITHUB, "workflows", "*.y*ml")):
            with open(path) as f:
                text = f.read()
            if os.path.basename(path) == "ci.yml":
                top = {k: v for k, v in yaml.safe_load(text).items() if k != "jobs"}
                text = yaml.dump(top)
            self.assertIsNone(TOKENS.search(text), path)

    def test_publish_jobs_need_approval_and_the_release_checks(self):
        for name, job in self.publish.items():
            with self.subTest(name):
                self.assertEqual(job["environment"], "marketplace-release")
                self.assertEqual(set(job["needs"]), {"build", "verify-release"})
                self.assertTrue(job["if"].startswith("success() &&"))

    def test_publish_jobs_check_the_tag_before_the_token_is_used(self):
        for name, job in self.publish.items():
            with self.subTest(name):
                steps = job["steps"]
                gate = runs(job).index(f'{GATE} tag "$GITHUB_REF_NAME"')
                token = next(i for i, s in enumerate(steps) if TOKENS.search(yaml.dump(s)))
                self.assertLess(gate, token)
                self.assertNotIn("continue-on-error", yaml.dump(job))

    def test_publish_jobs_use_no_shared_cache_or_install_scripts(self):
        for name, job in self.publish.items():
            with self.subTest(name):
                self.assertIn("npm ci --ignore-scripts", runs(job))
                self.assertNotIn("cache", yaml.dump(job).lower())

    def test_release_checks_run_before_approval(self):
        job = self.jobs["verify-release"]
        self.assertNotIn("environment", job)
        self.assertNotIn("continue-on-error", yaml.dump(job))
        self.assertEqual(job["if"], "github.event_name == 'release'")
        for check in ['tag "$GITHUB_REF_NAME"', "master", "approval marketplace-release"]:
            self.assertIn(f"{GATE} {check}", runs(job))
        self.assertTrue(any("does not match release tag" in run for run in runs(job)))

    def test_release_build_uses_no_shared_npm_cache(self):
        build = next(
            step
            for step in self.jobs["build"]["steps"]
            if step.get("uses") == "./.github/actions/common-build"
        )
        self.assertEqual(
            build["with"]["npm-cache"],
            "${{ github.event_name != 'release' && 'npm' || '' }}",
        )
        node = load("actions/common-build/action.yml")["runs"]["steps"][0]
        self.assertEqual(node["with"]["cache"], "${{ inputs.npm-cache }}")

    def test_release_vsix_is_kept_as_long_as_the_repository_allows(self):
        upload = next(
            step
            for step in self.jobs["build"]["steps"]
            if step.get("name") == "Upload checked VSIX"
        )
        self.assertEqual(
            upload["with"]["retention-days"],
            "${{ github.event_name == 'release' && 30 || 14 }}",
        )


if __name__ == "__main__":
    unittest.main()
