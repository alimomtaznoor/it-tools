#!/usr/bin/env bash
# Publish or remove one part of the gh-pages branch without touching the rest.
#   deploy-pages.sh publish . dist                 production (keeps pr-preview/)
#   deploy-pages.sh publish pr-preview/pr-12 dist  one preview
#   deploy-pages.sh remove  pr-preview/pr-12       one preview
# Needs GITHUB_TOKEN (contents: write) and GITHUB_REPOSITORY.
set -euo pipefail
mode=$1; target=$2; dist=${3:-}
[ -z "$dist" ] || dist=$(cd "$dist" && pwd)
case "$target" in .|pr-preview/pr-[0-9]*) ;; *) echo "bad target: $target" >&2; exit 2;; esac
remote="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
for attempt in 1 2 3 4 5 6 7 8; do
  work=$(mktemp -d); cd "$work"; git init -q .
  git remote add origin "$remote"
  if git fetch -q --depth=1 origin gh-pages 2>/dev/null; then git checkout -q -B gh-pages FETCH_HEAD
  else git checkout -q --orphan gh-pages; fi
  touch .nojekyll
  if [ "$target" = . ]; then
    find . -mindepth 1 -maxdepth 1 ! -name .git ! -name pr-preview ! -name .nojekyll -exec rm -rf {} +
    cp -a "$dist"/. .
  else
    rm -rf "$target"
    if [ "$mode" = publish ]; then mkdir -p "$target"; cp -a "$dist"/. "$target"/; fi
  fi
  git add -A
  if git diff --cached --quiet; then echo "gh-pages already up to date"; exit 0; fi
  git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit -q -m "$mode $target (${GITHUB_SHA:-manual})"
  if git push -q origin gh-pages; then echo "$mode $target: pushed on attempt $attempt"; exit 0; fi
  echo "push rejected (someone else deployed), retrying"; sleep $((RANDOM % 8 + 2))
done
echo "could not push to gh-pages" >&2; exit 1
