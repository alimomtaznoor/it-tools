#!/usr/bin/env bash
# Makes sure GitHub Pages publishes what was just pushed to the branch it serves.
#
# A push to that branch starts a Pages build by itself. GitHub's documentation however states that pushes made with
# the GITHUB_TOKEN do not, so this script does not take it for granted: when no build shows up for the tip of the
# branch within a minute, it requests one through the API (which is what the `pages: write` permission allows).
# It only fails when GitHub reports that the build of the tip failed; the deployment is verified separately.
#
# Environment: GH_TOKEN (contents: read, pages: write), GITHUB_REPOSITORY,
#              optionally PAGES_BRANCH (default: gh-pages) and PAGES_BUILD_GRACE (seconds, default: 60).

set -euo pipefail

branch="${PAGES_BRANCH:-gh-pages}"
grace="${PAGES_BUILD_GRACE:-60}"
tip=''

while :; do
  tip="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/${branch}" --jq '.object.sha' 2>/dev/null || true)"
  build="$(gh api "repos/${GITHUB_REPOSITORY}/pages/builds/latest" 2>/dev/null || true)"

  if [[ -n "$tip" && "$(jq -r '.commit? // ""' <<<"$build" 2>/dev/null || true)" == "$tip" ]]; then
    status="$(jq -r '.status // "unknown"' <<<"$build")"
    if [[ "$status" == errored ]]; then
      echo "::error title=GitHub Pages could not build ${branch}::$(jq -r '.error.message // "No error message."' <<<"$build")"
      exit 1
    fi
    echo "GitHub Pages picked up ${tip} (build status: ${status})."
    exit 0
  fi

  if (( SECONDS >= grace )); then
    break
  fi
  sleep 5
done

echo "GitHub Pages did not start a build for ${tip:-the tip of ${branch}} within ${grace}s, requesting one."
if ! error="$(gh api --method POST "repos/${GITHUB_REPOSITORY}/pages/builds" --silent 2>&1)"; then
  echo "::warning::Could not request a GitHub Pages build: ${error}"
fi
