#!/usr/bin/env bash
# Checks that a release may go to the marketplaces. ci.yml runs all three before it asks
# for approval, and `tag` again once approved, because approval can take days.
#
# Usage (from the checked-out release commit):
#   release-gate.sh tag <tag>            the tag on origin still points at this commit
#   release-gate.sh master               this commit is on master
#   release-gate.sh approval <env>       publishing to <env> needs someone else's approval
#                                        (reads GITHUB_REPOSITORY and GH_TOKEN)
set -euo pipefail

fail() {
  echo "::error::$1"
  exit 1
}

check_tag() {
  # Ask origin: the event payload and the local tag are both stale if the tag has moved.
  local refs commit head
  refs=$(git ls-remote origin "refs/tags/$1" "refs/tags/$1^{}") || fail "Could not read tag $1 from origin"
  # An annotated tag has a second, peeled `^{}` line with the commit; it comes last.
  commit=$(printf '%s\n' "$refs" | tail -n 1 | cut -f 1)
  [ -n "$commit" ] || fail "Tag $1 no longer exists on origin"
  head=$(git rev-parse HEAD)
  [ "$commit" = "$head" ] || fail "Tag $1 now points at $commit, but this run was started for $head"
  echo "Tag $1 points at $head"
}

check_master() {
  local status=0
  git fetch --quiet --no-tags origin +refs/heads/master:refs/remotes/origin/master || fail "Could not fetch master"
  git merge-base --is-ancestor HEAD refs/remotes/origin/master || status=$?
  case "$status" in
    0) echo "$(git rev-parse HEAD) is on master" ;;
    1) fail "$(git rev-parse HEAD) is not on master. Merge it, then create the release from master" ;;
    *) fail "Could not compare this commit with master (git exited $status)" ;;
  esac
}

# GitHub creates a missing environment without any protection, and the publish jobs would
# then run unapproved. So refuse unless the rules are really there.
check_approval() {
  local protected
  protected=$(gh api "repos/$GITHUB_REPOSITORY/environments/$1" --jq '
    .can_admins_bypass == false and any(.protection_rules[];
      .type == "required_reviewers" and .prevent_self_review == true and (.reviewers | length) > 0)
  ') || fail "Could not read the $1 environment. Set it up as described in CONTRIBUTING.md"
  [ "$protected" = "true" ] ||
    fail "The $1 environment must require a reviewer, prevent self-review and not let admins bypass it. See CONTRIBUTING.md"
  echo "Publishing to $1 needs someone else's approval"
}

case "${1:-} $#" in
  "tag 2") check_tag "$2" ;;
  "master 1") check_master ;;
  "approval 2") check_approval "$2" ;;
  *) fail "usage: release-gate.sh tag <tag> | master | approval <environment>" ;;
esac
