# CI, pull request previews and deployment

Everything runs on GitHub Actions and is served by GitHub Pages. No secret is needed besides the `GITHUB_TOKEN`
that GitHub gives to every workflow run.

| Workflow | Runs on | What it does |
| --- | --- | --- |
| [`ci.yml`](../.github/workflows/ci.yml) | every pull request, every push to `main` | lint, type check, unit tests, build, e2e tests on three browsers, the preview of the pull request, and the `ci` check |
| [`deploy-production.yml`](../.github/workflows/deploy-production.yml) | after `ci` succeeded for a push to `main`, or manually | builds a commit of `main`, publishes it to `https://OWNER.github.io/it-tools/` and verifies it |
| [`preview-cleanup.yml`](../.github/workflows/preview-cleanup.yml) | when a pull request is merged or closed, and once a day | removes the preview of pull requests that are not open anymore |

`docker-nightly-release.yml` and `releases.yml` are independent from all of this.

## Repository configuration (to do once, by hand)

The pipeline cannot do these steps itself: the `GITHUB_TOKEN` is not allowed to change repository settings.
**Do steps 1 and 2 before opening the first pull request**, otherwise its preview cannot be served and `ci` is red.

1. **Create the `gh-pages` branch.** GitHub Pages can only be pointed at a branch that exists.

   ```sh
   git switch --orphan gh-pages
   git commit --allow-empty -m "Initialize GitHub Pages"
   git push origin gh-pages
   git switch main
   ```

2. **Enable GitHub Pages on that branch.** _Settings > Pages > Build and deployment_: set _Source_ to
   **Deploy from a branch**, branch **`gh-pages`**, folder **`/ (root)`**, and save. Do not set a custom domain: the
   builds assume the site lives at `https://OWNER.github.io/it-tools/`.

   The deployment jobs check this setting and fail with a message pointing here when it is missing. If that happens,
   fix the setting and re-run the failed job.

3. **Require the `ci` check on `main`.** _Settings > Branches_ (or _Rules > Rulesets_): add a rule for `main` with
   _Require status checks to pass_ and select the check named **`ci`**. It is the only check to require: it is
   green only when every job that had to run succeeded, and red when any job failed or was cancelled.
   Remove the checks of the previous workflows (`test (1/3)`, ...) from the rule if they were required.

4. **Leave the `gh-pages` branch unprotected.** The pipeline replaces its single commit on every deployment, so a
   rule that requires pull requests, blocks force pushes or restricts who can push to `gh-pages` breaks
   deployments. Nobody should push to that branch by hand.

5. **Actions settings** (_Settings > Actions > General_), only if they were restricted:
   - the actions `actions/*` and `pnpm/action-setup` must be allowed to run;
   - _Workflow permissions_ can stay on _Read repository contents_: every job declares the permissions it needs;
   - if the `github-pages` environment (_Settings > Environments_) limits deployment branches, `gh-pages` must be
     allowed.

## What `ci` runs

| Job | Runs | Notes |
| --- | --- | --- |
| `changes` | always | decides what the run has to do |
| `lint`, `typecheck`, `unit`, `build` | code changes | separate jobs, sharing the pnpm store through the Actions cache (keyed on `pnpm-lock.yaml`) |
| `e2e (chromium)`, `e2e (firefox)`, `e2e (webkit)` | code changes | the whole Playwright suite, one job per browser, against the output of `build` |
| `e2e report` | whenever the e2e jobs ran, passed or not | merges their reports into one html report, uploaded as the **`playwright-report`** artifact |
| `preview / build`, `deploy`, `verify`, `comment` | pull requests from a branch of this repository | see [Pull request previews](#pull-request-previews) |
| `ci` | always | the check to require |

- **Documentation-only pull requests.** When every file of a pull request is a markdown file outside of `src/`,
  only `changes` and `ci` run: `ci` is green in about a minute and nothing is built, tested or previewed.
  Markdown files below `src/` are part of the application (they are compiled into tools such as the git and regex
  memos), so they count as code.
- **Pushes to a pull request** cancel whatever is still running for the previous push of that pull request.
  Runs on `main` are never cancelled.
- **Pull requests from forks** run all the checks with a read-only token. They get no preview and no comment, and
  `ci` does not expect one.
- **e2e browsers.** The e2e matrix lists the projects of `playwright.config.ts`; a project added there has to be
  added to the matrix of `ci.yml` as well.

## Pull request previews

Every pull request opened from a branch of this repository is deployed to
`https://OWNER.github.io/it-tools/pr-preview/pr-NUMBER/`.

1. `preview / build` builds the **head commit** of the pull request (not its merge with `main`) with
   `/it-tools/pr-preview/pr-NUMBER/` as base path. This job runs the pull request's code and only has read access.
2. `preview / deploy` copies the build into the `pr-preview/pr-NUMBER/` folder of the `gh-pages` branch. It is the
   only job with write access to the repository and it does not run any code of the pull request besides the
   pipeline scripts. It skips the deployment if the pull request was closed or received a new push in the meantime.
   GitHub Pages then publishes the branch on its own (the _pages build and deployment_ runs of the Actions tab).
3. `preview / verify` waits until GitHub Pages serves that commit, then opens the preview in a real browser with an
   empty profile (see [Verification](#verification-after-every-deployment)). The job fails otherwise, and so does
   `ci`.
4. `preview / comment` creates **one** comment on the pull request with the url of the preview and the sha of the
   deployed commit, and edits that same comment on every later push.

When the pull request is merged or closed, `preview-cleanup.yml` deletes the folder, waits until the url answers
with a 404 (a few minutes, the time GitHub Pages needs to publish the change) and edits the comment to say that the
preview was removed. A daily run of the same workflow removes any preview whose pull request is not open anymore,
in case a removal failed; it can also be started by hand (_Actions > preview-cleanup > Run workflow_).

Good to know:

- A preview is a complete copy of the application, including its own web app manifest and service worker, scoped
  to its folder. Production's service worker does not answer for `pr-preview/` urls (see
  `navigateFallbackDenylist` in `vite.config.ts`), so somebody who uses production still gets the pull request's
  own build at the preview url.
- A browser that visited a preview keeps the copy cached by that preview's service worker. After the preview is
  removed the server answers with a 404, but such a browser can still show its cached copy until the site data of
  `OWNER.github.io` is cleared.
- Reopening a pull request deploys its preview again.

## Production deployment

When `ci` succeeds for a push to `main`, `deploy-production.yml` builds that commit with `/it-tools/` as base path,
replaces the root of `gh-pages` with it (the `pr-preview/` folder is left alone), and verifies the result.

- Deployments run one at a time, from the build to the verification, and are never cancelled once started.
- When several commits are waiting, GitHub keeps the most recent one and cancels the older waiting runs: after two
  merges in a row production ends up on the later one.
- A deployment never replaces a newer commit of `main` by an older one. If runs finish in the wrong order, the
  older one is skipped with a notice (`published=false`).
- Deploying production does not touch previews, and deploying or removing a preview does not touch production or
  the other previews: every operation rewrites only its own folder, starting from the latest state of the branch,
  and is retried if another deployment changed the branch at the same time.

The commit currently served is public:

```sh
curl https://OWNER.github.io/it-tools/version.json
```

## Rolling back production

Production can be put back on any earlier commit of `main` (any commit that already contains this pipeline):

1. Find the sha of the last good commit (`git log main`, or the list of `deploy-production` runs).
2. _Actions > deploy-production > Run workflow_, branch **`main`**, and paste the **full sha**. Or:

   ```sh
   gh workflow run deploy-production.yml --ref main -f sha=<full sha of the good commit>
   ```

   The run builds that commit again, publishes it and verifies it, like any deployment. It takes a few minutes and
   waits for a deployment in progress to finish first.
3. Revert the faulty change on `main` through a pull request. **Until then, the next successful `ci` run on `main`
   deploys the tip of `main` again**, faulty change included. If a `deploy-production` run for the faulty commit is
   still waiting, cancel it.

Leaving the sha empty deploys the tip of `main`, which is also how to redeploy after a failed deployment.

## Verification after every deployment

Both kinds of deployments end with `.github/scripts/verify-deployment.mjs`, which fails the run unless, in a real
Chromium started on an empty profile:

- the url serves the commit that was just deployed (`version.json`, and the `it-tools:commit` meta tag of the html);
- the home page renders, its web app manifest and every icon of the manifest load, and the service worker installs
  with the deployment's folder as scope;
- following a link to a tool works;
- the url of a tool opened directly, in another empty profile, answers with a 200, shows that tool, and still does
  after a reload;
- no request failed or answered with an http error along the way.

It waits up to ten minutes for GitHub Pages to publish the commit before giving up.

## How the site is laid out

```
gh-pages
├── index.html, assets/, ...      production
├── token-generator.html, ...     one page per route, see below
├── 404.html                      the application, for unknown urls
├── version.json                  commit served by production
├── .nojekyll                     serve the files as they are
└── pr-preview/
    └── pr-123/                   preview of pull request #123 (same content, its own version.json)
```

- GitHub Pages only serves files, it cannot rewrite every url to `index.html`. `.github/scripts/prepare-pages-site.mjs`
  therefore writes a copy of `index.html` for every route (`/token-generator` is answered by `token-generator.html`),
  so that deep links and reloads get a real 200. The routes are read from `src/router.ts` and
  `src/tools/*/index.ts`; the build fails if a tool declares its route in a way the script does not understand.
- The branch always contains a single commit. Builds are large and change entirely with every deployment, keeping
  their history would grow the repository for no benefit: rolling back rebuilds the wanted commit instead.

## Tool versions

Nothing is hardcoded in the workflows:

- **Node.js** comes from `.nvmrc`, **pnpm** from the `packageManager` field of `package.json`, **Playwright** and its
  browsers from `pnpm-lock.yaml`.
- Actions are pinned to a full commit sha, with the version in a comment next to it.
- Jobs run on `ubuntu-24.04` rather than `ubuntu-latest`, because the system packages Playwright installs for its
  browsers depend on the distribution.

Constraints to keep in mind when updating them:

- Playwright loads this project's TypeScript files as ES modules, which needs Node.js 18.19 or newer.
- Playwright 1.62 and newer need Node.js 20: `@playwright/test` is limited to `~1.61` until `.nvmrc` moves to a
  newer Node.js.

## Troubleshooting

- **"GitHub Pages is not enabled" / "not served from the gh-pages branch"**: see
  [Repository configuration](#repository-configuration-to-do-once-by-hand), then re-run the failed job.
- **The verification times out waiting for a commit**: look at the _pages build and deployment_ runs in the Actions
  tab, GitHub Pages may be slow or failing. Re-running the failed `verify` job is enough once Pages caught up.
  A push to `gh-pages` starts such a run by itself; should GitHub not start one within a minute, the deployment job
  requests it through the API (`.github/scripts/ensure-pages-build.sh`, the reason for its `pages: write`
  permission) and says so in its log.
- **A preview is still there after its pull request was closed**: run `preview-cleanup` by hand.
- **`ci` is red although every visible job is green**: open the `ci` job, it lists the job that was required and
  did not succeed (for example a job that was skipped because the one before it failed).
