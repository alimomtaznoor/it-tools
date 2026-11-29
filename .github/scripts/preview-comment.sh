#!/usr/bin/env bash
# Keeps the single "preview" comment of a pull request up to date.
#
# Usage:
#   preview-comment.sh <pr-number> deployed   <url> <sha>   the preview serves <sha> and passed its verification
#   preview-comment.sh <pr-number> unverified <url> <sha>   <sha> was published but its verification failed
#   preview-comment.sh <pr-number> removed                  the preview was deleted (pull request closed or merged)
#
# The comment is found again through a hidden marker, so every call edits the same comment instead of adding one.
# "removed" only edits: a pull request that never had a preview does not get a comment.
#
# Environment: GH_TOKEN (pull-requests: write), GITHUB_REPOSITORY, and optionally GITHUB_SERVER_URL / GITHUB_RUN_ID.

set -euo pipefail

readonly MARKER='<!-- it-tools:pr-preview -->'

pr_number="${1:-}"
state="${2:-}"
url="${3:-}"
sha="${4:-}"

[[ "$pr_number" =~ ^[1-9][0-9]*$ ]] || { echo "::error::Invalid pull request number: '$pr_number'" >&2; exit 1; }

now="$(date -u '+%Y-%m-%d %H:%M UTC')"
run=''
if [[ -n "${GITHUB_RUN_ID:-}" ]]; then
  run=" ([workflow run](${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}))"
fi
commit="[\`${sha}\`](${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/commit/${sha})"

case "$state" in
  deployed)
    body="${MARKER}
### Preview

| | |
| --- | --- |
| **Preview** | ${url} |
| **Commit** | ${commit} |
| **Status** | Deployed and verified on ${now}${run} |

The preview is updated on every push and removed when the pull request is merged or closed."
    ;;
  unverified)
    body="${MARKER}
### Preview

| | |
| --- | --- |
| **Preview** | ${url} |
| **Commit** | ${commit} |
| **Status** | :warning: Published on ${now}, but the post-deployment verification failed${run} |

The preview may be broken or still serve a previous commit."
    ;;
  removed)
    body="${MARKER}
### Preview removed

The preview of this pull request was removed on ${now} because the pull request was merged or closed${run}."
    ;;
  *)
    echo "::error::Unknown state '$state' (expected deployed, unverified or removed)" >&2
    exit 1
    ;;
esac

if [[ "$state" != removed ]]; then
  [[ "$url" == https://* && "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::A url and a full commit sha are required" >&2; exit 1; }
fi

comments="$(gh api --paginate "repos/${GITHUB_REPOSITORY}/issues/${pr_number}/comments?per_page=100" \
  --jq ".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"${MARKER}\"))) | .id")"
comment_id="${comments%%$'\n'*}"

if [[ -n "$comment_id" ]]; then
  gh api --method PATCH "repos/${GITHUB_REPOSITORY}/issues/comments/${comment_id}" -f body="$body" --silent
  echo "Updated comment ${comment_id} of pull request #${pr_number} (${state})."
elif [[ "$state" == removed ]]; then
  echo "Pull request #${pr_number} has no preview comment: nothing to update."
else
  gh api --method POST "repos/${GITHUB_REPOSITORY}/issues/${pr_number}/comments" -f body="$body" --silent
  echo "Created the preview comment of pull request #${pr_number} (${state})."
fi
