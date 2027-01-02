# merge-when

[![GitHub](https://img.shields.io/badge/GitHub-181717?logo=github&logoColor=white)](https://github.com/ExaDev/merge-when) [![Release](https://img.shields.io/github/v/release/ExaDev/merge-when)](https://github.com/ExaDev/merge-when/releases/latest) [![CI](https://img.shields.io/github/actions/workflow/status/ExaDev/merge-when/ci.yml?branch=main)](https://github.com/ExaDev/merge-when/actions)

Merges a pull request, marks a draft ready for review, rewrites its branch without merge commits, or rebases it when it has fallen behind its base, once conditions you list all hold, without relying on GitHub's own auto-merge or branch protection. [`merge-when-green`](https://github.com/ExaDev/merge-when-green) is this action with the conditions for "labelled, green and discussed" filled in.

## When to use this

- **A private repository on the Free plan**, where GitHub offers neither auto-merge nor required status checks.
- **A repository where auto-merge is switched off**, by a repository or organisation setting you can't or won't change.
- **Merge rules kept in a workflow rather than in settings**: wait for one aggregate check on the exact head commit, for every review thread to be resolved, for approvals, or for a particular author, whichever plan the repository is on.
- **A setup with no personal access token to hand out**: a GitHub App or a deploy key can do the merge instead.

Where GitHub's native auto-merge with required checks is available and does what you need, use that. Nothing here stops anyone merging by hand; the action only saves waiting.

## Use

The action has no triggers of its own, so a workflow supplies them. Run it when CI finishes, and again when the label is added or the pull request leaves draft, so a pull request that already meets the conditions merges at once.

```yaml
name: Merge when

on:
  workflow_run:
    workflows: [CI]
    types: [completed]
  pull_request_target:
    types: [labeled, ready_for_review]

concurrency:
  group: merge-when-${{ github.event.workflow_run.head_sha || github.event.pull_request.head.sha }}
  cancel-in-progress: false

permissions:
  contents: read
  pull-requests: read
  checks: read

jobs:
  merge:
    if: >-
      (github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success')
      || (github.event_name == 'pull_request_target' && contains(github.event.pull_request.labels.*.name, 'automerge'))
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          merge-token: ${{ secrets.MERGE_TOKEN }}
          when: |
            label: automerge
            check: Required checks
            not-draft
            threads-resolved
```

Do not add a checkout step that fetches pull request code. Running no pull request code is what makes the `pull_request_target` trigger safe.

By default GitHub blocks `pull_request_target` in public repositories, enforced from 2 December 2026 ([GitHub's guide](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)). In a public repository, create an [Actions policy](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution) targeting this workflow file, with an event rule that allows `pull_request_target`. The rule is an allowlist, so name every other event the file uses too (`workflow_run` in the example above). Without the policy, adding the label or marking a pull request ready merges nothing, while `workflow_run` still does. Every other workflow that uses the trigger, such as the one under [Linearising a branch](#linearising-a-branch), needs the same.

A pull request is considered only when it still has the commit that triggered the run at its head, and the merge is pinned to that commit, so a push made after the conditions held is never merged unseen.

## Conditions

`when` lists one condition per line, and every line must hold. Blank lines and lines starting with `#` are ignored. An unknown condition, or a value given to a condition that takes none or missing from one that needs it, fails the run before any pull request is touched, so a typo can't silently drop a safeguard. The checking is done by [`when-core`](https://github.com/ExaDev/when-core), shared by the `when` actions.

| Condition          | Holds when                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label: <name>`    | the pull request carries the label                                                                                                                                                  |
| `check: <name>`    | a check run of that name succeeded on the head commit. Point it at one aggregate job that `needs` every other job and runs with `if: always()`, so it passes only when they all did |
| `threads-resolved` | no review thread is unresolved (more than 100 threads counts as unresolved)                                                                                                         |
| `not-draft`        | the pull request is ready for review                                                                                                                                                |
| `approvals: <n>`   | at least `n` reviewers' latest review is an approval and none requests changes                                                                                                      |
| `author: <a>, <b>` | the author's login is one of those listed, such as `dependabot[bot]`                                                                                                                |
| `base: <branch>`   | the pull request targets that branch                                                                                                                                                |
| `behind`           | the base branch has commits the pull request's head lacks                                                                                                                           |

## Marking drafts ready

With `then: ready`, a draft whose conditions all hold is marked ready for review instead of merged. Run it beside a merge workflow so that agents or people can open pull requests as drafts and leave them to become reviewable, and then mergeable, once CI is green:

```yaml
name: Ready when

on:
  workflow_run:
    workflows: [CI]
    types: [completed]

concurrency:
  group: ready-when-${{ github.event.workflow_run.head_sha }}
  cancel-in-progress: false

permissions:
  contents: read
  pull-requests: read
  checks: read

jobs:
  ready:
    if: github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          then: ready
          merge-token: ${{ secrets.MERGE_TOKEN }}
          when: |
            label: automerge
            check: Required checks
            threads-resolved
```

- **CI has to run on drafts.** The aggregate check must report on a draft's head commit, so don't skip CI jobs with `if: github.event.pull_request.draft == false` or leave `ready_for_review` as the only trigger; GitHub's default `pull_request` types already include drafts.
- **The token must not be `GITHUB_TOKEN`.** GitHub starts no workflow from an event that token caused, so a pull request it marked ready would never trigger the `ready_for_review` run of the merge workflow. Give `merge-token`, or `app-id` and `app-private-key`; the action refuses to run without one.
- **`then: ready` takes no merge settings.** `not-draft` (which a draft can never meet), `merge-method`, `ssh-key`, `update-behind`, `merge-behind` and `allow-merge-commits` are each rejected before any pull request is touched.
- **It is reversible but not pinned.** `gh pr ready` has no head-commit pin, so a push landing between the check and the call is readied with it. A pull request readied wrongly goes back with `gh pr ready <number> --undo`.

## Linearising a branch

With `then: linearise`, a pull request whose branch holds merge commits is rebased onto its base and the result is pushed to its branch with a lease on the head commit that was checked, so CI runs on the new head. A rebase drops the merge commits and replays the rest, which loses any conflict resolved inside one, so the branch is rewritten only when the rebased tree is the tree that merging the head into the base gives. Otherwise nothing is pushed and the run says the branch needs rebasing by hand. A pull request with no merge commits, or from a fork, is left alone. It needs `merge-token`, `app-id` or `ssh-key`, never `GITHUB_TOKEN`, whose push would start no CI run, and takes no `merge-method`, `update-behind` or `merge-behind`.

Run it when a pull request is opened or pushed to, under the same `pull_request_target` caution as the merge: nothing here checks out or runs pull request code, since the rebase happens in a fresh repository holding only the fetched commits.

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, reopened]

jobs:
  linearise:
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          then: linearise
          ssh-key: ${{ secrets.MERGE_DEPLOY_KEY }}
          when: |
            not-draft
```

A `fast-forward` merge refuses a pull request that still has merge commits, because its push would put them on the base branch, unless `allow-merge-commits: true` says they belong there (a subtree merge, whose merge commit is the content a rebase would drop). With `update-behind`, such a pull request that has fallen behind its base is brought up to date by merging the base into it, a push that only adds commits, since a rebase would drop its merge commits.

## Rebasing a branch

`then: rebase` brings a pull request that has fallen behind its base up to date: its commits are replayed onto the base and pushed to its branch with a lease on the head that was read, so CI runs on the new head and a later run can merge it. It is a different effect from `linearise`, which removes merge commits: a branch that is both behind and holds merge commits is left alone by `rebase`, which says to linearise it first, since a rebase would drop those merge commits and any conflict resolved inside one. A pull request whose head already contains its base is left alone, whatever the conditions say. A rebase that conflicts pushes nothing and the run says the branch needs updating by hand. A fork's pull request is left alone, and the credential rules are those of `linearise`: `merge-token`, `app-id` or `ssh-key`, never `GITHUB_TOKEN`, with no `merge-method`, `update-behind` or `merge-behind`.

What triggers it is a push to the base branch, which moves every open pull request's base and changes no pull request's head, so unlike the other effects it does not look for the pull requests that have the triggering commit at their head. It considers every open pull request, each at the head it has now, and the `when` lines decide which are rebased. `behind` is the condition that makes the run a no-op for those already up to date; `label` keeps it to the pull requests that opted in, and a `not-draft` line leaves drafts alone.

```yaml
on:
  push:
    branches: [main]

concurrency:
  group: rebase-when
  cancel-in-progress: false

jobs:
  rebase:
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          then: rebase
          ssh-key: ${{ secrets.MERGE_DEPLOY_KEY }}
          when: |
            label: automerge
            behind
```

## Merging dependency updates

`ExaDev/merge-when/dependency-updates` merges Dependabot's minor and patch pull requests into the default branch, but only versions that have been public for seven days. A package that was taken over is usually found out and withdrawn within that time. Anything it can't judge stays open for a person, such as updates to workflow files, dependencies from git, npm's own `package-lock.json` and repositories without a lockfile.

```yaml
name: Dependency updates

on:
  schedule:
    - cron: "17 */6 * * *"
  workflow_dispatch:

concurrency:
  group: dependency-updates
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write
  checks: read
  statuses: read

jobs:
  merge:
    runs-on: ubuntu-latest
    steps:
      - id: app
        uses: actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1 # v3.2.0
        with:
          app-id: ${{ vars.MERGE_APP_ID }}
          private-key: ${{ secrets.MERGE_APP_PRIVATE_KEY }}
      - uses: ExaDev/merge-when/dependency-updates@v1
        with:
          required-check: Required checks # the exact name of your aggregate job
          merge-token: ${{ steps.app.outputs.token }}
```

Each run looks at every open Dependabot pull request and merges it when all of this holds:

- Its head commit has passed every check, the workflow job named by `required-check` among them.
- Every commit is one GitHub signed for Dependabot.
- It changes only plain versions in `package.json`, `pnpm-workspace.yaml` and `Cargo.toml`, each together with its lockfile, and the lockfiles `pnpm-lock.yaml` (version 9) and `Cargo.lock` (version 3 or 4).
- No dependency moves to another major version, whether on its own or inside a group. An indirect package that changes major only because its parent was updated doesn't count.
- Every version the lockfile did not install before, indirect ones included, was published at least `minimum-age-days` ago according to npm or crates.io, and has the checksum the registry gives for it. Security updates are no exception.

A version the lockfile already installs was accepted before, so it isn't dated again when another package starts to use it. Anything else is left open, and the log says why. Nothing is ever merged because a lookup failed: if a registry doesn't answer, or doesn't know the version, the pull request stays open and the run fails, so that somebody sees it.

**A pull request that is too young is not forgotten.** The next scheduled run judges it again from the start, so it merges within one interval of its youngest version reaching the age. That is why the workflow needs a `schedule`.

**To merge an urgent fix sooner**, read what the new version changes, then merge the pull request yourself, with the button or `gh pr merge <number> --rebase`. The action is not a required check, so it doesn't stand in the way.

The dates come from npm and crates.io. A repository that installs the same packages from somewhere else, such as a registry of its own or a vendored folder, is dated by the public release all the same.

The merge is pinned to the commit that was judged. The base branch may have moved on since its checks ran, so let your release wait for the checks on that branch. Don't use GitHub's own auto-merge on the same pull requests: it would also merge a newer commit that Dependabot pushes later, without the age check.

| Input              | Default        | Meaning                                                                                                                              |
| ------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `required-check`   | required       | The workflow job that must have succeeded, by its exact name; a commit status doesn't count                                          |
| `minimum-age-days` | `7`            | How long every new version must have been public, 7 or more                                                                          |
| `base`             | default branch | The branch a pull request must target                                                                                                |
| `merge-method`     | `rebase`       | `rebase`, `squash` or `merge`                                                                                                        |
| `merge-token`      | `github.token` | Performs the merge. One made with `GITHUB_TOKEN` starts no further workflow, so use a GitHub App's token where a release must follow |
| `read-token`       | `github.token` | Reads pull requests, checks and files                                                                                                |
| `dry-run`          | `false`        | Anything else only reports                                                                                                           |

The `merged` output lists the numbers of the merged pull requests.

## Lost connections

A read of GitHub's API that never got an answer, or got a gateway error (502, 503 or 504), is tried again before the run fails, as is a fetch or push whose connection failed. A write through the API is never repeated, since one that lost its answer may have been applied.

## Re-running jobs lost to the runner

A job on a self-hosted runner that restarts mid-job ends failed or cancelled, the aggregate check fails and nothing is merged until someone re-runs the failed jobs. With `rerun-lost-runners: <n>` (default `0`, which does nothing), a `workflow_run` that did not succeed has the check-run annotations of every job that did not succeed (anything but success, skipped, neutral or still running) read, and its failed jobs are re-run when every one of them carries a runner-loss annotation (its message starts `The self-hosted runner lost communication with the server`). A job that failed with a test or build error, or was cancelled by its own timeout (its message starts `The job has exceeded the maximum execution time`), is never re-run, and one such job stops the re-run of the others. The run's attempt number bounds it: a run past attempt `n` is left alone, so `n` re-runs at most. Any other event (a label added, say) names no run, so nothing is re-run and the pull request is merged on its conditions as usual. A job is classified by its annotation and never by its conclusion, except that a `timed_out` job without a runner-loss annotation counts as a timeout: a job lost to its runner can show as failed with its running step left without a conclusion, and one stopped by its timeout shows as cancelled. Each job is written to the step summary as re-run or left alone with the reason.

The workflow that runs the action must be triggered by `workflow_run` and let the job start when the run did not succeed, and the token that re-runs the run is `read-token` (`github.token` by default), which needs `actions: write`. A run that did succeed is merged as usual. It is only used with `then: merge`.

```yaml
permissions:
  contents: read
  pull-requests: read
  checks: read
  actions: write

jobs:
  merge:
    if: github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          merge-token: ${{ secrets.MERGE_TOKEN }}
          rerun-lost-runners: 2
          when: |
            label: automerge
            check: Required checks
```

## Credentials

How the merge is made decides which credential you give. At most one of `merge-token`, `app-id` and `ssh-key`.

| Method                                        | Credential                                                                                                                                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rebase`, `squash`, `merge` (through the API) | `merge-token`, a personal access token or a GitHub App installation token, or `app-id` with `app-private-key`, which mints an installation token for the repository (the app needs read and write on contents and pull requests) |
| `fast-forward`                                | any of the above, pushing over HTTPS, or `ssh-key`, a write deploy key, pushing over SSH                                                                                                                                         |

A deploy key is an SSH key and cannot call the API, so it only works with `fast-forward`. Use a credential other than `GITHUB_TOKEN` when the merge should start workflows (a release on `main`), because GitHub does not start workflows from pushes made with `GITHUB_TOKEN`. A protected base branch needs the credential's identity to be a bypass actor.

With `ssh-key`, a fetch or push whose connection fails is tried again on GitHub's other SSH port, moving between port 22 and [port 443 at `ssh.github.com`](https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port), and stays on the one that connects, so a runner that cannot reach port 22 still merges.

`fast-forward` fetches the pull request's head and pushes that exact commit to the base branch, which GitHub records as the pull request being merged. Because it is a push of existing commits, a pull request that is behind its base is not merged (the push is rejected) and is left for its author to update, unless `update-behind: true`: the action then rebases the head branch onto the base and pushes it back with a lease on the head it saw, so CI runs on the new head and a later run merges it. Fork pull requests and rebases that conflict are left alone. A pull request counts as behind only when the base, fetched again after the rejected push, is not contained in its head; any other failed push fails the run with git's error. A fetch or push whose connection fails is tried up to three times in all, for every effect that uses git. Over SSH, a connection that cannot be opened or stops answering is given up on, so it counts as one that failed.

With `merge-behind: true`, a pull request that is behind its base is merged instead with a merge commit: the action merges the head that passed the check into the base as it is now, with the base as first parent and the head as second, and pushes that commit to the base branch. The head becomes part of the base, so GitHub records the pull request as merged, and the push starts the base branch's workflows. Nothing is pushed to the pull request's branch, and its checks are not run again, so this ends the loop `update-behind` falls into when the base moves faster than CI finishes: each rebase gives the pull request a new head, whose checks must pass again before a later run can merge it. A pull request that is not behind is still fast-forwarded, so the base branch stays linear whenever it can. The push is not forced, so it fails if the base moves while the merge commit is being made; the action then merges onto the new base, up to three times in all. A pull request that doesn't merge cleanly, or whose base keeps moving, is left to `update-behind` when it is set and left alone when it is not. A fork's pull request is merged onto the base like any other, and its branch is never pushed to.

The trade-off: the combined tree, the pull request's head merged with whatever reached the base after its checks started, is never checked before it lands. The checks that run on a push to the base branch are what test it, so they must run on that push, and a failure there is fixed on the base branch, as it would be after any merge made without a required up-to-date check. Use `update-behind` alone where every tree must pass before it reaches the base, and accept that it may never converge while the base moves faster than CI finishes.

## Merging over release commits

A release that commits to the base branch, such as a version bump and the changelog, puts every open pull request behind it, and with `update-behind` each of them then runs its checks again although nothing they test has changed. With `release-files`, a `fast-forward` pull request whose conditions hold, and which is behind its base only by release commits, is rebased onto the base and merged without its checks running again. The base branch stays linear.

```yaml
permissions:
  contents: write
  pull-requests: read
  checks: read

jobs:
  merge:
    runs-on: ubuntu-latest
    steps:
      - uses: ExaDev/merge-when@v1
        with:
          merge-method: fast-forward
          ssh-key: ${{ secrets.MERGE_DEPLOY_KEY }}
          update-behind: true
          release-files: scripts/release-version-files.txt
          release-authors: semantic-release-bot@martynus.net, 41898282+github-actions[bot]@users.noreply.github.com
          when: |
            label: automerge
            check: Required checks
```

`release-files` is the path of a file in the repository that lists the files a release may change, one path per line, with blank lines and lines starting with `#` skipped. `CHANGELOG.md` is always one of them. It is off unless set. Each commit the base has gained since the pull request left it is judged by itself, and has to meet all of these:

- It has one parent, and only edits files that already exist and are listed: no addition, deletion or change of mode.
- Its author's and its committer's email addresses are both in `release-authors`.
- GitHub's [activity log](https://docs.github.com/en/rest/repos/repos#list-repository-activities) records `release-pusher` pushing it, as the last commit of a push. The addresses in a commit are whatever its maker wrote, so this is what ties it to the release automation. The default, `github-actions[bot]`, is the login of a push made with `GITHUB_TOKEN`; a push made with a deploy key is logged as the user who added the key.

The pull request must not change the list, or any file those commits changed, and must not come from a fork or hold merge commits. The list is read from the commit where the pull request left the base, so neither side can extend it, and what is pushed has to differ from the tested tree by exactly the release's own changes. Anything else leaves the pull request to `merge-behind` and `update-behind` as if `release-files` were not set, with the reason in the step summary. When GitHub's activity log can't be read, the run fails and nothing is merged.

GitHub marks a pull request merged when its head reaches the base, so its branch is moved to the rebased commits just before the base is. That push is made with the job's `GITHUB_TOKEN`, which needs `contents: write`, because a push by another credential would start the very checks this avoids; a run GitHub records for it waits for approval and takes no runner. `GITHUB_TOKEN` can't push a change to a workflow file, so a pull request that makes one is left to `update-behind`. The base is pushed with the merge credential, never forced, and starts the base branch's workflows as any merge does; if it has moved meanwhile, the branch is put back to the tested head and the new base is judged afresh. A ruleset that requires checks on the base branch refuses the rebased commits unless the merge credential may bypass it.

## Inputs

| Input                       | Default               | Meaning                                                                                                                   |
| --------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `when`                      | required              | The conditions, above                                                                                                     |
| `then`                      | `merge`               | `merge`, `ready` to mark a draft ready for review, `linearise` or `rebase`                                                |
| `merge-method`              | `rebase`              | `rebase`, `squash`, `merge` or `fast-forward`, for `then: merge`                                                          |
| `merge-token`               |                       | An API token                                                                                                              |
| `app-id`, `app-private-key` |                       | A GitHub App to mint a token from                                                                                         |
| `ssh-key`                   |                       | A write deploy key, for `fast-forward`, `linearise` and `rebase`                                                          |
| `update-behind`             | `false`               | For `fast-forward`, rebase a behind pull request instead of leaving it                                                    |
| `merge-behind`              | `false`               | For `fast-forward`, merge a behind pull request with a merge commit                                                       |
| `release-files`             |                       | For `fast-forward`, the file listing what a release commit may change, which turns on merging over release commits, above |
| `release-authors`           |                       | With `release-files`, the email addresses of release commits, separated by commas                                         |
| `release-pusher`            | `github-actions[bot]` | With `release-files`, the login that pushes release commits                                                               |
| `allow-merge-commits`       | `false`               | For `fast-forward`, merge a pull request that holds merge commits                                                         |
| `rerun-lost-runners`        | `0`                   | For `then: merge`, how often a run lost to its runner is re-run, above                                                    |
| `read-token`                | `github.token`        | Token used to read pull requests, checks and review threads; re-runs runs                                                 |
| `head-sha`                  | event's head commit   | Commit to act on                                                                                                          |

## Development

`npm test` runs the [bats](https://bats-core.readthedocs.io) suite for `merge.sh` against fake `gh` and `git` executables (and the real `git` where the commits themselves are what is judged) and the unit tests for the release plugins, and `npm run shellcheck` lints the script. CI also runs the composite action itself from the checkout, so its `when-core` step is exercised against the published `v1`, and commitlint, actionlint, typecheck, lint and format checks, aggregated into one `Required Checks` job.

This repository merges its own labelled pull requests with the action, using `fast-forward` and the release deploy key (`.github/workflows/merge-when.yml`).

Releases are made by semantic-release from conventional commits on `main`: it tags the version, publishes the GitHub Release with the changelog entry and a full changelog link, and moves the major tag (`v1`) that consumers pin to, with a release of that name carrying the changelog for the whole major version.
