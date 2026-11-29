#!/usr/bin/env bash
# Publishes to (or removes from) the branch served by GitHub Pages.
#
# Layout of the branch:
#   /                      production (the build of main)
#   /pr-preview/pr-<n>/    preview of pull request <n>
#   /.nojekyll             makes Pages serve the files as they are
#
# Usage:
#   pages-publish.sh production <site-dir>          replace production, keep every preview
#   pages-publish.sh preview <pr-number> <site-dir> replace the preview of one pull request, keep everything else
#   pages-publish.sh remove <pr-number>...          remove the previews of the given pull requests
#   pages-publish.sh list-previews                  print the pull request numbers that have a preview
#
# Environment:
#   GH_TOKEN            token used to push (and to compare commits), required unless PAGES_REMOTE needs no auth
#   PAGES_REMOTE        git url of the repository (default: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY.git)
#   PAGES_BRANCH        branch served by GitHub Pages (default: gh-pages)
#   PAGES_SHA           commit the site was built from (production and preview), used in the commit message
#   PAGES_ALLOW_OLDER   "true" to let production go back to a commit older than the deployed one (rollback)
#
# Several workflow runs write to the branch at the same time (previews of different pull requests, production,
# clean-ups). Every write therefore starts from the current tip, only touches its own folder, and is pushed with a
# compare-and-swap (--force-with-lease on the tip it started from). When another run got there first the push is
# rejected and the whole operation is retried on the new tip, so no run can undo the work of another one.
#
# The branch always holds a single commit: build outputs are large and change with every deployment, keeping their
# history would make the repository grow without bound. Rollbacks rebuild the wanted commit instead (see docs/ci.md).

set -euo pipefail

readonly PREVIEWS_DIR='pr-preview'
readonly MAX_ATTEMPTS=12

branch="${PAGES_BRANCH:-gh-pages}"
remote="${PAGES_REMOTE:-${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}.git}"

log() { printf '%s\n' "$*" >&2; }
fail() { printf '::error::%s\n' "$*" >&2; exit 1; }
output() { if [[ -n "${GITHUB_OUTPUT:-}" ]]; then printf '%s\n' "$1" >>"$GITHUB_OUTPUT"; fi; }

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

require_pr_number() {
  [[ "$1" =~ ^[1-9][0-9]*$ ]] || fail "Invalid pull request number: '$1'"
}

require_site_dir() {
  [[ -f "$1/index.html" ]] || fail "'$1' is not a built site (index.html is missing)"
  [[ ! -e "$1/$PREVIEWS_DIR" ]] || fail "The site must not contain a '$PREVIEWS_DIR' entry, it is reserved for pull request previews"
}

mode="${1:-}"
[[ -n "$mode" ]] || usage
shift

pr_numbers=()
site_dir=''
case "$mode" in
  production)
    [[ $# -eq 1 ]] || usage
    site_dir="$(cd "$1" && pwd)"
    require_site_dir "$site_dir"
    ;;
  preview)
    [[ $# -eq 2 ]] || usage
    require_pr_number "$1"
    pr_numbers=("$1")
    site_dir="$(cd "$2" && pwd)"
    require_site_dir "$site_dir"
    ;;
  remove)
    [[ $# -ge 1 ]] || usage
    for number in "$@"; do require_pr_number "$number"; done
    pr_numbers=("$@")
    ;;
  list-previews)
    [[ $# -eq 0 ]] || usage
    ;;
  *) usage ;;
esac

# --- A scratch repository: only git objects and an index are needed, nothing is ever checked out -------------------

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

export GIT_DIR="$workdir/repo.git"
export GIT_WORK_TREE="$workdir/empty"
export GIT_INDEX_FILE="$workdir/index"
export GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME='github-actions[bot]'
export GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

mkdir -p "$GIT_WORK_TREE"
git init --quiet --initial-branch=scratch "$GIT_DIR"
cd "$GIT_WORK_TREE"
git config core.autocrlf false
git config gc.auto 0
git remote add origin "$remote"
if [[ -n "${GH_TOKEN:-}" ]]; then
  # The token stays in the environment: it is neither written to disk nor part of a command line.
  # (The empty value first drops any helper configured on the machine; the helper is evaluated by git, not here.)
  git config credential.helper ''
  # shellcheck disable=SC2016
  git config --add credential.helper '!f() { test "$1" = get && printf "username=x-access-token\npassword=%s\n" "$GH_TOKEN"; }; f'
fi

# Prints the id of the tree made of the content of a directory (hidden and ignored files included).
tree_of_directory() {
  local index="$workdir/index.site"
  rm -f "$index"
  (cd "$1" && GIT_WORK_TREE="$1" GIT_INDEX_FILE="$index" git add --all --force . >/dev/null)
  GIT_INDEX_FILE="$index" git write-tree
}

# Sets $tip to the commit at the tip of the branch, or to '' when the branch does not exist yet.
fetch_tip() {
  local heads
  heads="$(git ls-remote --heads origin "refs/heads/$branch")" || return 1
  if [[ -z "$heads" ]]; then
    tip=''
    return 0
  fi
  git fetch --quiet --no-tags --depth=1 origin "+refs/heads/$branch:refs/pages/tip" || return 1
  tip="$(git rev-parse --verify --quiet refs/pages/tip)"
}

tip_has() { [[ -n "$tip" ]] && git rev-parse --verify --quiet "$tip:$1" >/dev/null; }

deployed_sha() { # $1: path of a version.json in the branch
  tip_has "$1" || return 0
  git cat-file blob "$tip:$1" | jq -r '.sha // empty' 2>/dev/null || true
}

list_previews() {
  tip_has "$PREVIEWS_DIR" || return 0
  git ls-tree --name-only "$tip:$PREVIEWS_DIR" | sed -n 's/^pr-\([1-9][0-9]*\)$/\1/p' | sort -n
}

remove_from_index() { # $1: folder
  git ls-files -z -- "$1/" | git update-index -z --force-remove --stdin
}

# How the candidate commit relates to the deployed one: ahead, behind, identical, diverged or unknown.
compare_commits() { # $1: deployed, $2: candidate
  if [[ -n "${PAGES_COMPARE_CMD:-}" ]]; then
    "$PAGES_COMPARE_CMD" "$1" "$2"
  else
    gh api "repos/${GITHUB_REPOSITORY}/compare/$1...$2" --jq '.status' 2>/dev/null || echo unknown
  fi
}

if [[ "$mode" == list-previews ]]; then
  fetch_tip || fail "Could not read '$branch' from $remote"
  list_previews
  exit 0
fi

site_tree=''
if [[ -n "$site_dir" ]]; then
  site_tree="$(tree_of_directory "$site_dir")"
fi
empty_blob="$(git hash-object -w --stdin </dev/null)"

for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt++)); do
  if ! fetch_tip; then
    log "Attempt $attempt/$MAX_ATTEMPTS: could not fetch '$branch'."
    sleep $((attempt * 2 + RANDOM % 5))
    continue
  fi

  rm -f "$GIT_INDEX_FILE"
  case "$mode" in
    production)
      if [[ "${PAGES_ALLOW_OLDER:-false}" != true && -n "${PAGES_SHA:-}" ]]; then
        current="$(deployed_sha version.json)"
        if [[ -n "$current" && "$current" != "$PAGES_SHA" ]]; then
          relation="$(compare_commits "$current" "$PAGES_SHA")"
          if [[ "$relation" == behind ]]; then
            log "::notice::Production already serves $current, which is newer than $PAGES_SHA: nothing to deploy."
            output 'published=false'
            output 'skipped-reason=superseded'
            exit 0
          fi
          log "Deployed commit $current -> $PAGES_SHA ($relation)."
        fi
      fi
      git read-tree "$site_tree"
      if tip_has "$PREVIEWS_DIR"; then
        git read-tree --prefix="$PREVIEWS_DIR/" "$tip:$PREVIEWS_DIR"
      fi
      message="Deploy ${PAGES_SHA:-site} to production"
      ;;
    preview)
      if [[ -n "$tip" ]]; then git read-tree "$tip"; else git read-tree --empty; fi
      remove_from_index "$PREVIEWS_DIR/pr-${pr_numbers[0]}"
      git read-tree --prefix="$PREVIEWS_DIR/pr-${pr_numbers[0]}/" "$site_tree"
      message="Deploy ${PAGES_SHA:-site} to $PREVIEWS_DIR/pr-${pr_numbers[0]}"
      ;;
    remove)
      if [[ -z "$tip" ]]; then
        log "Branch '$branch' does not exist: nothing to remove."
        output 'published=false'
        exit 0
      fi
      git read-tree "$tip"
      removed=()
      for number in "${pr_numbers[@]}"; do
        if tip_has "$PREVIEWS_DIR/pr-$number"; then
          remove_from_index "$PREVIEWS_DIR/pr-$number"
          removed+=("pr-$number")
        fi
      done
      if [[ ${#removed[@]} -eq 0 ]]; then
        log "No preview to remove for: ${pr_numbers[*]}."
        output 'published=false'
        exit 0
      fi
      message="Remove $PREVIEWS_DIR/{$(IFS=,; echo "${removed[*]}")}"
      ;;
  esac

  # Without it, Jekyll would drop the files and folders starting with an underscore.
  git update-index --add --cacheinfo "100644,$empty_blob,.nojekyll"

  tree="$(git write-tree)"
  if [[ -n "$tip" && "$tree" == "$(git rev-parse "$tip^{tree}")" ]]; then
    log "'$branch' is already up to date ($tip)."
    output 'published=true'
    output "pages-commit=$tip"
    exit 0
  fi

  if [[ -n "${GITHUB_RUN_ID:-}" ]]; then
    message+=$'\n\n'"${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
  fi
  commit="$(git commit-tree "$tree" -m "$message")"

  # Compare-and-swap: only succeeds when the branch still is where this attempt started from
  # (an empty expected value means "the branch must not exist yet").
  if git push --quiet --force-with-lease="refs/heads/$branch:$tip" origin "$commit:refs/heads/$branch"; then
    log "Pushed $commit to '$branch': ${message%%$'\n'*}."
    output 'published=true'
    output "pages-commit=$commit"
    exit 0
  fi

  log "Attempt $attempt/$MAX_ATTEMPTS: '$branch' moved (or the push failed), retrying on its new tip."
  sleep $((attempt + RANDOM % 5))
done

fail "Could not update '$branch' after $MAX_ATTEMPTS attempts."
