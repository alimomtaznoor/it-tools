#!/usr/bin/env bash
# Fails with an actionable message when GitHub Pages is not configured the way the pipeline expects: served from the
# root of the gh-pages branch. Without it a deployment would only be noticed by a verification timing out.
#
# Environment: GH_TOKEN (pages: read), GITHUB_REPOSITORY, optionally PAGES_BRANCH (default: gh-pages).

set -euo pipefail

branch="${PAGES_BRANCH:-gh-pages}"
readonly HELP="Open Settings > Pages and set 'Source' to 'Deploy from a branch', branch '${branch}', folder '/ (root)', then re-run this job. See docs/ci.md."

if ! site="$(gh api "repos/${GITHUB_REPOSITORY}/pages" 2>&1)"; then
  if grep -q 'HTTP 404' <<<"$site"; then
    echo "::error title=GitHub Pages is not enabled::The '${branch}' branch was updated but nothing serves it. ${HELP}"
    exit 1
  fi
  # Not being able to read the configuration is not a reason to block a deployment.
  echo "::warning::Could not read the GitHub Pages configuration: ${site}"
  exit 0
fi

build_type="$(jq -r '.build_type // ""' <<<"$site")"
source_branch="$(jq -r '.source.branch // ""' <<<"$site")"
source_path="$(jq -r '.source.path // ""' <<<"$site")"

if [[ "$build_type" != legacy || "$source_branch" != "$branch" || "$source_path" != / ]]; then
  echo "::error title=GitHub Pages is not served from the ${branch} branch::Current source: build type '${build_type}', branch '${source_branch}', folder '${source_path}'. ${HELP}"
  exit 1
fi

echo "GitHub Pages serves the root of '${branch}' at $(jq -r '.html_url' <<<"$site")"
