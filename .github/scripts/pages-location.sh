#!/usr/bin/env bash
# Where a deployment lives on GitHub Pages.
#
# Usage:
#   pages-location.sh url  production            https://<owner>.github.io/<repository>/
#   pages-location.sh url  preview <pr-number>   https://<owner>.github.io/<repository>/pr-preview/pr-<n>/
#   pages-location.sh base production|preview [<pr-number>]   the same, without the origin (the Vite base path)
#
# The repository comes from $GITHUB_REPOSITORY (owner/name).

set -euo pipefail

kind="${1:-}"
target="${2:-}"
pr_number="${3:-}"

[[ "${GITHUB_REPOSITORY:-}" == */* ]] || { echo "::error::GITHUB_REPOSITORY is not set" >&2; exit 1; }
owner="${GITHUB_REPOSITORY%%/*}"
name="${GITHUB_REPOSITORY#*/}"

base="/${name}/"
case "$target" in
  production) ;;
  preview)
    [[ "$pr_number" =~ ^[1-9][0-9]*$ ]] || { echo "::error::Invalid pull request number: '$pr_number'" >&2; exit 1; }
    base+="pr-preview/pr-${pr_number}/"
    ;;
  *) echo "::error::Unknown target '$target' (expected production or preview)" >&2; exit 1 ;;
esac

case "$kind" in
  base) echo "$base" ;;
  url) echo "https://${owner,,}.github.io${base}" ;;
  *) echo "::error::Unknown kind '$kind' (expected url or base)" >&2; exit 1 ;;
esac
