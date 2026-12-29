#!/usr/bin/env bash
# Applies $THEN to each open pull request that satisfies every condition in $WHEN: merges it, marks a draft ready for review, rewrites its branch without merge commits, or rebases it onto its base. Merge, ready and linearise consider the pull requests that have $HEAD_SHA at their head; rebase considers every open pull request, each at its own head.
#
# The action's when-core step has already checked WHEN and THEN against this script's vocabulary and failed the run on anything it doesn't know, before this script starts.
#
# Inputs (environment):
#   GH_TOKEN      reads pull requests, checks and review threads
#   REPO          owner/name
#   HEAD_SHA      the commit the triggering event is about; not used by rebase, whose trigger is a push to the base branch
#   WHEN          one condition per line, as when-core outputs them (blank lines and lines starting with # are skipped, so raw input also runs):
#                   label: <name>        the pull request carries the label
#                   check: <name>        a check run of that name succeeded on the head commit
#                   threads-resolved     no review thread is unresolved
#                   not-draft            the pull request is ready for review
#                   approvals: <n>       at least n approvals and no outstanding request for changes
#                   author: <a>, <b>     the author's login is one of those listed
#                   base: <branch>       the pull request targets that branch
#                   behind               the base branch has commits the pull request's head lacks
#   THEN          merge; ready to mark a draft ready for review (with MERGE_TOKEN, never GITHUB_TOKEN, so ready_for_review workflows start); or linearise to rebase a pull request that has merge commits onto its base and push the result to its branch (with MERGE_TOKEN or SSH_KEY, never GITHUB_TOKEN, so CI starts on the new head); or rebase to bring a pull request that is behind its base up to date, with the same credential rule
#   MERGE_METHOD  for merge: rebase (when empty), squash or merge (through the API, with MERGE_TOKEN), or fast-forward (a push of the head commit to the base branch, with MERGE_TOKEN over https or SSH_KEY over SSH); ready takes none
#   MERGE_TOKEN   an API token: a personal access token or a GitHub App installation token
#   SSH_KEY       the private half of a write deploy key, for fast-forward, linearise and rebase only
#   UPDATE_BEHIND true to bring a fast-forward pull request that is behind its base up to date and push the result to its branch (never a fork's), instead of leaving it: by a rebase, or by merging the base in when the pull request holds merge commits, which a rebase would drop
#   RERUN_LOST_RUNNERS  for merge: how many times a workflow run may be re-run because a runner was lost (0 or unset: never). A run that did not succeed has its failed and cancelled jobs' annotations read, and its failed jobs are re-run only when every one of them was lost to the runner; the pull requests are then left for the re-run's own completion to merge
#   RUN_ID        the workflow run whose jobs are read, from the workflow_run event. Empty on any other event (a label added, say), where RERUN_LOST_RUNNERS has no run to act on and the merge goes on as without it. The token that reads pull requests (GH_TOKEN) needs actions: write to re-run a run
#   MERGE_BEHIND  true to merge a fast-forward pull request that is behind its base by pushing a merge commit of its head onto the base branch (base first parent, head second), instead of leaving it or updating it; one that doesn't merge cleanly, or whose base keeps moving under the push, is left to UPDATE_BEHIND. The pull request's own checks are not run on the combined tree, so the base branch's checks are what test it
#   RELEASE_FILES path, in the repository, of a file that lists the files a release commit may change, one path per line (blank lines and lines starting with # are skipped); CHANGELOG.md is always one of them. Set, it lets a fast-forward pull request that is behind its base only by release commits be rebased onto the base and merged without its checks running again; empty (the default) never does. See merge_over_releases
#   RELEASE_AUTHORS  with RELEASE_FILES: the email addresses release commits are made with, separated by commas. A commit is one of them only when its author and its committer both are
#   RELEASE_PUSHER   with RELEASE_FILES: the login GitHub records as having pushed the release commits
#   BRANCH_TOKEN     with RELEASE_FILES: the job's GITHUB_TOKEN with contents: write, which moves the pull request's branch to the rebased commits without starting a CI run on them
#   ALLOW_MERGE_COMMITS true to fast-forward a pull request that holds merge commits, which puts them on the base branch, instead of refusing it; only for merge-method fast-forward
set -euo pipefail

: "${WHEN:?when is required}"
: "${THEN:?then is required}"

fail() {
  echo "$1" >&2
  exit 1
}

conditions=()
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  case "$line" in
    "" | "#"*) ;;
    *) conditions+=("$line") ;;
  esac
done <<<"$WHEN"
[ "${#conditions[@]}" != 0 ] || fail "when has no conditions."

# Every combination of then with the other inputs is checked here, before any pull request is touched.
case "$THEN" in
  merge)
    MERGE_METHOD="${MERGE_METHOD:-rebase}"
    case "$MERGE_METHOD" in
      rebase | squash | merge)
        : "${MERGE_TOKEN:?a merge token is required for merge-method $MERGE_METHOD}"
        [ -z "${SSH_KEY-}" ] || fail "ssh-key is only used by merge-method fast-forward."
        [ "${ALLOW_MERGE_COMMITS-false}" = false ] || fail "allow-merge-commits is only used by merge-method fast-forward."
        [ "${MERGE_BEHIND-false}" = false ] || fail "merge-behind is only used by merge-method fast-forward."
        [ -z "${RELEASE_FILES-}" ] || fail "release-files is only used by merge-method fast-forward."
        ;;
      fast-forward)
        { [ -z "${MERGE_TOKEN-}" ] || [ -z "${SSH_KEY-}" ]; } || fail "Give fast-forward one credential, a token or an ssh-key, not both."
        { [ -n "${MERGE_TOKEN-}" ] || [ -n "${SSH_KEY-}" ]; } || fail "merge-method fast-forward needs a token or an ssh-key."
        ;;
      *) fail "merge-method must be rebase, squash, merge or fast-forward, not \"$MERGE_METHOD\"." ;;
    esac
    ;;
  ready)
    # Only a draft can be marked ready, so a not-draft condition would never hold.
    for condition in "${conditions[@]}"; do
      [ "$condition" != not-draft ] || fail "then: ready acts on drafts, so it can't be combined with the not-draft condition."
    done
    [ -z "${MERGE_METHOD-}" ] || fail "merge-method is only used by then: merge."
    [ -z "${SSH_KEY-}" ] || fail "ssh-key is only used by then: merge with merge-method fast-forward."
    [ "${UPDATE_BEHIND-false}" = false ] || fail "update-behind is only used by then: merge with merge-method fast-forward."
    [ "${ALLOW_MERGE_COMMITS-false}" = false ] || fail "allow-merge-commits is only used by then: merge with merge-method fast-forward."
    [ "${MERGE_BEHIND-false}" = false ] || fail "merge-behind is only used by then: merge with merge-method fast-forward."
    [ -z "${RELEASE_FILES-}" ] || fail "release-files is only used by then: merge with merge-method fast-forward."
    # GitHub starts no workflow from an event caused by GITHUB_TOKEN, so marking a pull request ready with it would never trigger the ready_for_review runs that act on it next.
    [ -n "${MERGE_TOKEN-}" ] || fail "then: ready needs merge-token or app-id, so the ready_for_review event starts workflows, which GITHUB_TOKEN can't."
    ;;
  linearise)
    [ -z "${MERGE_METHOD-}" ] || fail "merge-method is only used by then: merge."
    [ "${UPDATE_BEHIND-false}" = false ] || fail "update-behind is only used by then: merge with merge-method fast-forward."
    [ "${ALLOW_MERGE_COMMITS-false}" = false ] || fail "allow-merge-commits is only used by then: merge with merge-method fast-forward."
    [ "${MERGE_BEHIND-false}" = false ] || fail "merge-behind is only used by then: merge with merge-method fast-forward."
    [ -z "${RELEASE_FILES-}" ] || fail "release-files is only used by then: merge with merge-method fast-forward."
    { [ -z "${MERGE_TOKEN-}" ] || [ -z "${SSH_KEY-}" ]; } || fail "Give then: linearise one credential, a token or an ssh-key, not both."
    # GitHub starts no workflow from a push made with GITHUB_TOKEN, so the rewritten branch would never get the CI run that decides whether it merges.
    { [ -n "${MERGE_TOKEN-}" ] || [ -n "${SSH_KEY-}" ]; } || fail "then: linearise needs merge-token, app-id or ssh-key, so the push starts CI, which GITHUB_TOKEN can't."
    ;;
  rebase)
    [ -z "${MERGE_METHOD-}" ] || fail "merge-method is only used by then: merge."
    [ "${UPDATE_BEHIND-false}" = false ] || fail "update-behind is only used by then: merge with merge-method fast-forward."
    [ "${ALLOW_MERGE_COMMITS-false}" = false ] || fail "allow-merge-commits is only used by then: merge with merge-method fast-forward."
    [ "${MERGE_BEHIND-false}" = false ] || fail "merge-behind is only used by then: merge with merge-method fast-forward."
    [ -z "${RELEASE_FILES-}" ] || fail "release-files is only used by then: merge with merge-method fast-forward."
    { [ -z "${MERGE_TOKEN-}" ] || [ -z "${SSH_KEY-}" ]; } || fail "Give then: rebase one credential, a token or an ssh-key, not both."
    # GitHub starts no workflow from a push made with GITHUB_TOKEN, so the rebased branch would never get the CI run that decides whether it merges.
    { [ -n "${MERGE_TOKEN-}" ] || [ -n "${SSH_KEY-}" ]; } || fail "then: rebase needs merge-token, app-id or ssh-key, so the push starts CI, which GITHUB_TOKEN can't."
    ;;
  *) fail "then must be merge, ready, linearise or rebase, not \"$THEN\"." ;;
esac

if [ -n "${RELEASE_FILES-}" ]; then
  [ -n "${RELEASE_AUTHORS-}" ] || fail "release-files needs release-authors, the email addresses release commits are made with."
  [ -n "${RELEASE_PUSHER-}" ] || fail "release-files needs release-pusher, the login that pushes release commits."
  [ -n "${BRANCH_TOKEN-}" ] || fail "release-files needs the job's GITHUB_TOKEN."
elif [ -n "${RELEASE_AUTHORS-}" ]; then
  fail "release-authors is only used with release-files."
fi

case "${RERUN_LOST_RUNNERS:-0}" in
  0) ;;
  *[!0-9]*) fail "rerun-lost-runners must be a whole number, not \"$RERUN_LOST_RUNNERS\"." ;;
  *)
    [ "$THEN" = merge ] || fail "rerun-lost-runners is only used by then: merge."
    ;;
esac

owner="${REPO%%/*}"
name="${REPO##*/}"

# How many times a fetch or push is tried in all while its connection keeps failing, and the seconds waited before the second try, which each later wait grows by.
GIT_ATTEMPTS=3
GIT_RETRY_DELAY=5
# What ssh and git write when the connection failed, as opposed to the remote answering and refusing. "Could not read from remote repository" is not here, because a refused credential ends with it too.
transport_failure='Connection (closed|reset|refused|timed out)|Timeout, server .* not responding|Operation timed out|kex_exchange_identification|ssh: connect to host|Could not resolve host|Failed to connect to|Broken pipe|remote end hung up|early EOF|RPC failed|returned error: 5[0-9][0-9]|SSL_ERROR_SYSCALL|GnuTLS recv error'

# Moves GIT_SSH_COMMAND between port 22 and port 443 (https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port). Does nothing for a push over HTTPS. HostKeyAlias holds the second endpoint to the host key known for github.com.
switch_ssh_port() {
  [ -n "${ssh_command-}" ] || return 0
  if [ "$GIT_SSH_COMMAND" = "$ssh_command" ]; then
    export GIT_SSH_COMMAND="$ssh_command -o HostName=ssh.github.com -o Port=443 -o HostKeyAlias=github.com"
  else
    export GIT_SSH_COMMAND="$ssh_command"
  fi
}

# Runs a fetch or push in $work with the push credential, writing git's output to stderr. A transport failure is tried again, up to GIT_ATTEMPTS times in all, which is safe because a push that reached the remote before the connection failed is up to date when repeated. Over SSH each new try uses GitHub's other SSH port, since a runner can lose its route to port 22 for longer than all the tries last, and the port that last connected is kept for the rest of the run. Returns git's status from the last try.
git_remote() {
  local attempt=1 code output
  while true; do
    code=0
    output=$(git -C "$work" ${git_auth[@]+"${git_auth[@]}"} "$@" 2>&1) || code=$?
    [ -z "$output" ] || printf '%s\n' "$output" >&2
    [ "$code" != 0 ] || return 0
    { [ "$attempt" -lt "$GIT_ATTEMPTS" ] && [[ "$output" =~ $transport_failure ]]; } || return "$code"
    echo "git $1 lost its connection on try $attempt of $GIT_ATTEMPTS; trying again." >&2
    switch_ssh_port
    sleep "$((attempt * GIT_RETRY_DELAY))"
    attempt=$((attempt + 1))
  done
}

# How many times a read of GitHub's API is tried in all while its connection keeps failing, and the seconds waited before the second try, which each later wait grows by.
API_ATTEMPTS=3
API_RETRY_DELAY=5
# What gh writes when the request never got an answer or a gateway answered for GitHub, as opposed to GitHub refusing it.
api_transport_failure='TLS handshake timeout|i/o timeout|context deadline exceeded|Client.Timeout|connection (reset|refused)|unexpected EOF|": EOF|no such host|dial tcp|HTTP 50[234]'

# Runs a gh command that only reads, printing what it wrote to stdout once it succeeds. A transport failure is tried again, up to API_ATTEMPTS times in all; a write never goes through here, because one that lost its answer may have been applied. Returns gh's status from the last try.
gh_read() {
  local attempt=1 code output errors
  errors=$(mktemp)
  while true; do
    code=0
    output=$(gh "$@" 2>"$errors") || code=$?
    cat "$errors" >&2
    if [ "$code" != 0 ] && [ "$attempt" -lt "$API_ATTEMPTS" ] && [[ "$(<"$errors")" =~ $api_transport_failure ]]; then
      echo "gh $1 lost its connection on try $attempt of $API_ATTEMPTS; trying again." >&2
      sleep "$((attempt * API_RETRY_DELAY))"
      attempt=$((attempt + 1))
      continue
    fi
    rm -f "$errors"
    [ -z "$output" ] || printf '%s\n' "$output"
    return "$code"
  done
}

# How many times one pull request that is behind is merged (with a merge commit, or rebased over release commits) while its base keeps moving under the push, before it is left to update-behind.
MERGE_ATTEMPTS=3
# Who the commits this script makes are by: a rebased or merged branch, or a merge commit on the base.
identity=(-c user.name=github-actions[bot] -c user.email=github-actions[bot]@users.noreply.github.com)

# Returns 0 when commit $1 is an ancestor of commit $2 in $work and 1 when it is not. Any other answer from git settles neither, so it ends the run.
is_ancestor() {
  local code=0
  git -C "$work" merge-base --is-ancestor "$1" "$2" || code=$?
  [ "$code" -le 1 ] || exit "$code"
  return "$code"
}

# Sets $reason and returns 1 when a condition doesn't hold for pull request $2, whose JSON is $3.
holds() {
  local condition="$1" number="$2" pr="$3" value
  value="${condition#*: }"
  case "$condition" in
    "label: "*)
      jq -e --arg v "$value" 'any(.labels[]; .name == $v)' <<<"$pr" >/dev/null || { reason="isn't labelled $value"; return 1; }
      ;;
    "check: "*)
      local passed
      passed=$(gh_read api "repos/$REPO/commits/$HEAD_SHA/check-runs" -f check_name="$value" --method GET \
        --jq '[.check_runs[] | select(.conclusion == "success")] | length')
      [ "$passed" != 0 ] || { reason="\"$value\" hasn't passed on $HEAD_SHA yet"; return 1; }
      ;;
    threads-resolved)
      # More than 100 threads cannot all be seen, so that counts as unresolved rather than risk merging past one.
      local unresolved
      # shellcheck disable=SC2016 # $owner, $name and $number are GraphQL variables, not shell ones.
      unresolved=$(gh_read api graphql -F owner="$owner" -F name="$name" -F number="$number" -f query='
        query($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
            }
          }
        }' --jq '.data.repository.pullRequest.reviewThreads
          | if .pageInfo.hasNextPage then 100 else [.nodes[] | select(.isResolved | not)] | length end')
      [ "$unresolved" = 0 ] || { reason="has unresolved review thread(s)"; return 1; }
      ;;
    not-draft)
      [ "$(jq -r '.isDraft' <<<"$pr")" = false ] || { reason="is a draft"; return 1; }
      ;;
    "approvals: "*)
      local approvals blocking
      approvals=$(jq '[.latestReviews[] | select(.state == "APPROVED")] | length' <<<"$pr")
      blocking=$(jq '[.latestReviews[] | select(.state == "CHANGES_REQUESTED")] | length' <<<"$pr")
      { [ "$approvals" -ge "$value" ] && [ "$blocking" = 0 ]; } || { reason="has $approvals approval(s) and $blocking request(s) for changes, not the $value approval(s) needed"; return 1; }
      ;;
    "author: "*)
      jq -e --arg v "$value" '.author.login as $a | ($v | split(",") | map(gsub("^\\s+|\\s+$"; ""))) | index($a) != null' <<<"$pr" >/dev/null \
        || { reason="isn't by $value"; return 1; }
      ;;
    "base: "*)
      [ "$(jq -r '.baseRefName' <<<"$pr")" = "$value" ] || { reason="doesn't target $value"; return 1; }
      ;;
    behind)
      local behind_by base_ref
      base_ref=$(jq -r '.baseRefName' <<<"$pr")
      behind_by=$(gh_read api "repos/$REPO/compare/$base_ref...$HEAD_SHA" --jq '.behind_by')
      [ "$behind_by" != 0 ] || { reason="isn't behind $base_ref"; return 1; }
      ;;
    # when-core rejects an unknown condition before this script runs; one reaching here must still never hold vacuously.
    *) fail "Unknown condition: \"$condition\"." ;;
  esac
}

# Pushes a merge commit of $HEAD_SHA onto refs/remotes/base, as fetched into $work, to the base branch $base for pull request $number. The base is the first parent, so the base branch's first-parent history stays its own. The push is not forced, so it fails when the base has moved since the fetch; the base is then fetched again and the merge rebuilt on it, up to MERGE_ATTEMPTS times in all. Sets merge_result to merged, landed (the head reached the base some other way), conflict or raced (the base kept moving), since the caller must not test the function's status in a condition, where errexit would be off for everything it runs. A push refused while the base stayed put ends the run.
merge_into_base() {
  local attempt=1 code parent tree commit
  while true; do
    parent=$(git -C "$work" rev-parse refs/remotes/base)
    code=0
    tree=$(git -C "$work" merge-tree --write-tree refs/remotes/base "$HEAD_SHA") || code=$?
    # merge-tree exits 1 for a conflict and above 1 when it could not merge at all.
    if [ "$code" = 1 ]; then
      merge_result=conflict
      return 0
    fi
    [ "$code" = 0 ] || exit "$code"
    commit=$(git -C "$work" "${identity[@]}" commit-tree "$tree" -p "$parent" -p "$HEAD_SHA" -m "Merge pull request #$number from $head_ref")
    code=0
    git_remote push -q "$remote" "$commit:refs/heads/$base" || code=$?
    if [ "$code" = 0 ]; then
      merge_result=merged
      return 0
    fi
    git_remote fetch -q "$remote" "+refs/heads/$base:refs/remotes/base"
    if is_ancestor "$HEAD_SHA" refs/remotes/base; then
      merge_result=landed
      return 0
    fi
    [ "$(git -C "$work" rev-parse refs/remotes/base)" != "$parent" ] || fail "#$number's merge commit could not be pushed to $base, which has not moved; git's error is above."
    if [ "$attempt" -ge "$MERGE_ATTEMPTS" ]; then
      merge_result=raced
      return 0
    fi
    echo "$base moved while #$number was being merged into it; merging it again onto the new $base."
    attempt=$((attempt + 1))
  done
}

# Prints $1 without the white space at either end.
trim() {
  local text="${1#"${1%%[![:space:]]*}"}"
  printf '%s\n' "${text%"${text##*[![:space:]]}"}"
}

# Prints how the tree of commit $2 differs from that of commit $1 in $work: one line per path, with the modes, blobs and status, and a rename shown as a deletion and an addition.
tree_changes() {
  git -C "$work" -c core.quotePath=false diff-tree -r --no-renames --raw --no-abbrev "$1^{tree}" "$2^{tree}"
}

# Decides whether everything refs/remotes/base, as fetched into $work, has gained over $HEAD_SHA is release commits, and sets release_refusal to the reason when it is not, or to nothing when it is. Each gained commit is judged by itself, so a change that a later one reverts still counts. A release commit has one parent, changes existing files only (no addition, deletion, or change of mode), all of them listed in $RELEASE_FILES or CHANGELOG.md, has an author and a committer in $RELEASE_AUTHORS, and was the last commit of a push by $RELEASE_PUSHER. The names in a commit are whatever its maker wrote, so the push GitHub recorded is what shows that the release automation made it. The list is read from where the pull request left the base, a commit its own changes cannot reach. Sets the variable instead of returning a status, since the caller must not test the function in a condition, where errexit would be off for everything it runs.
judge_gained_commits() {
  local fork_point list line gained activity commit parents role email changes meta path old_mode new_mode
  local -a allowed=(CHANGELOG.md)
  release_refusal=""
  fork_point=$(git -C "$work" merge-base refs/remotes/base "$HEAD_SHA")
  if ! list=$(git -C "$work" cat-file blob "$fork_point:$RELEASE_FILES"); then
    release_refusal="$base has no $RELEASE_FILES where the pull request left it"
    return 0
  fi
  while IFS= read -r line; do
    line=$(trim "$line")
    case "$line" in
      "" | "#"*) ;;
      *) allowed+=("$line") ;;
    esac
  done <<<"$list"
  if [ "${#allowed[@]}" = 1 ]; then
    release_refusal="$RELEASE_FILES lists no file"
    return 0
  fi
  # A pull request that changes the list may add a file holding a copy of the version, which the releases it missed did not rewrite.
  changes=$(tree_changes "$fork_point" "$HEAD_SHA")
  while IFS=$'\t' read -r meta path; do
    if [ "$path" = "$RELEASE_FILES" ]; then
      release_refusal="the pull request changes $RELEASE_FILES"
      return 0
    fi
  done <<<"$changes"
  gained=$(git -C "$work" rev-list --parents "$HEAD_SHA..refs/remotes/base")
  activity=$(gh_read api "repos/$REPO/activity?ref=refs/heads/$base&activity_type=push&per_page=100")
  while read -r commit parents; do
    case "$parents" in
      "" | *" "*)
        release_refusal="$commit does not have exactly one parent"
        return 0
        ;;
    esac
    for role in ae ce; do
      email=$(git -C "$work" log -1 --no-show-signature --format="%$role" "$commit")
      if ! contains "$email" "${release_authors[@]}"; then
        release_refusal="$commit is by <$email>, which is not in release-authors"
        return 0
      fi
    done
    changes=$(tree_changes "$parents" "$commit")
    if [ -z "$changes" ]; then
      release_refusal="$commit changes no file"
      return 0
    fi
    while IFS=$'\t' read -r meta path; do
      read -r old_mode new_mode _ <<<"${meta#:}"
      if ! contains "$path" "${allowed[@]}"; then
        release_refusal="$commit changes $path, which $RELEASE_FILES does not list"
        return 0
      fi
      # An absent side of an added or deleted file has mode 000000.
      if [ "$old_mode" != "$new_mode" ]; then
        release_refusal="$commit does more to $path than edit it"
        return 0
      fi
    done <<<"$changes"
    if ! jq -e --arg after "$commit" --arg pusher "$RELEASE_PUSHER" \
      'any(.[]; .after == $after and .activity_type == "push" and .actor.login == $pusher)' <<<"$activity" >/dev/null; then
      release_refusal="GitHub has no record of $RELEASE_PUSHER pushing $commit"
      return 0
    fi
  done <<<"$gained"
}

# Succeeds when $1 is one of the other arguments.
contains() {
  local wanted="$1" item
  shift
  for item in "$@"; do
    [ "$item" != "$wanted" ] || return 0
  done
  return 1
}

# Moves the pull request's branch $head_ref from commit $1 to commit $2 with the job's GITHUB_TOKEN, whose push starts no workflow that takes a runner. Returns git's status.
move_branch() {
  # git_remote and switch_ssh_port see these in place of the merge credential's.
  local ssh_command="" git_auth
  git_auth=(-c "http.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$BRANCH_TOKEN" | base64 | tr -d '\n')")
  git_remote push -q "https://github.com/$REPO.git" "$2:refs/heads/$head_ref" "--force-with-lease=refs/heads/$head_ref:$1"
}

# Puts the pull request's branch back to $HEAD_SHA, whose checks passed, when it is at the rebased commit $1. Sets release_result to moved when the branch is at neither, because someone has pushed to it since.
restore_branch() {
  local at
  git_remote fetch -q "$remote" "+refs/heads/$head_ref:refs/remotes/head"
  at=$(git -C "$work" rev-parse refs/remotes/head)
  if [ "$at" = "$1" ]; then
    move_branch "$1" "$HEAD_SHA" || fail "#$number's branch is at $1, whose checks have not run, and could not be put back to $HEAD_SHA; git's error is above."
  elif [ "$at" != "$HEAD_SHA" ]; then
    release_result=moved
  fi
}

# Rebases pull request $number, which is behind its base $base, onto the base and pushes the result to it, when all the base has gained is release commits (judge_gained_commits) and the rebased tree differs from the tested one by exactly what they changed. The base stays linear, and what lands is the tested tree with the releases' own edits.
#
# GitHub records a pull request as merged when its head reaches the base, so its branch is moved to the rebased commits first and the base after. The push to the base is not forced, so it fails when the base has moved since it was judged; the branch is then put back, and the new base is judged from the start, up to MERGE_ATTEMPTS times in all.
#
# Sets release_result to merged, landed (the head reached the base some other way), moved (someone pushed to the branch meanwhile) or refused, with the reason in release_refusal and the branch at $HEAD_SHA. It sets a variable for the reason given at judge_gained_commits.
merge_over_releases() {
  local attempt=1 parent rebased fork_point gained_changes code
  release_result=refused
  while true; do
    if [ "$(jq -r '.isCrossRepository' <<<"$pr")" = true ]; then
      release_refusal="it comes from a fork, whose branch can't be moved"
      return 0
    fi
    if [ "$has_merge_commits" = true ]; then
      release_refusal="it has merge commits, which a rebase would drop"
      return 0
    fi
    judge_gained_commits
    [ -z "$release_refusal" ] || return 0
    parent=$(git -C "$work" rev-parse refs/remotes/base)
    git -C "$work" checkout -q --detach "$HEAD_SHA"
    if ! git -C "$work" "${identity[@]}" rebase -q refs/remotes/base; then
      git -C "$work" rebase --abort
      release_refusal="it doesn't rebase cleanly"
      return 0
    fi
    rebased=$(git -C "$work" rev-parse HEAD)
    fork_point=$(git -C "$work" merge-base "$parent" "$HEAD_SHA")
    # A file that both the pull request and a release changed merges into content that neither the checks nor the release has seen, even when it merges cleanly.
    gained_changes=$(tree_changes "$fork_point" "$parent")
    if [ "$(tree_changes "$HEAD_SHA" "$rebased")" != "$gained_changes" ]; then
      release_refusal="it changes a file that the releases changed too"
      return 0
    fi
    if ! move_branch "$HEAD_SHA" "$rebased"; then
      release_refusal="GITHUB_TOKEN could not move its branch, which takes contents: write and a pull request that changes no workflow file"
      restore_branch "$rebased"
      return 0
    fi
    code=0
    git_remote push -q "$remote" "$rebased:refs/heads/$base" || code=$?
    if [ "$code" = 0 ]; then
      release_result=merged
      return 0
    fi
    git_remote fetch -q "$remote" "+refs/heads/$base:refs/remotes/base"
    if is_ancestor "$rebased" refs/remotes/base; then
      release_result=landed
      return 0
    fi
    restore_branch "$rebased"
    [ "$release_result" != moved ] || return 0
    [ "$(git -C "$work" rev-parse refs/remotes/base)" != "$parent" ] || fail "#$number could not be pushed to $base, which has not moved; git's error is above."
    if [ "$attempt" -ge "$MERGE_ATTEMPTS" ]; then
      release_refusal="$base kept moving"
      return 0
    fi
    echo "$base moved while #$number was being merged over its release commits; judging it again."
    attempt=$((attempt + 1))
  done
}

# Brings pull request $number, which is behind its base $base, up to date when UPDATE_BEHIND is true and it isn't from a fork, by pushing to its branch in $work: a rebase, or a merge of the base when it holds merge commits ($has_merge_commits). Otherwise says why it was left.
update_behind() {
  if [ "${UPDATE_BEHIND-}" != true ]; then
    echo "#$number can't be fast-forwarded onto $base; it needs updating first."
  elif [ "$(jq -r '.isCrossRepository' <<<"$pr")" = "true" ]; then
    echo "#$number is behind $base but comes from a fork, so its branch can't be updated."
  else
    git -C "$work" checkout -q --detach "$HEAD_SHA"
    if [ "$has_merge_commits" = true ]; then
      # A rebase drops merge commits, and with them the content a subtree merge brought, so the base is merged into the branch instead and the branch only grows.
      if git -C "$work" "${identity[@]}" merge -q --no-edit refs/remotes/base; then
        git_remote push -q "$remote" "HEAD:refs/heads/$head_ref" "--force-with-lease=refs/heads/$head_ref:$HEAD_SHA"
        echo "#$number was behind $base; merged $base into it, and CI will run on the new head."
      else
        git -C "$work" merge --abort
        echo "#$number is behind $base and doesn't merge cleanly; it needs updating by hand."
      fi
    elif git -C "$work" "${identity[@]}" rebase -q refs/remotes/base; then
      git_remote push -q "$remote" "HEAD:refs/heads/$head_ref" "--force-with-lease=refs/heads/$head_ref:$HEAD_SHA"
      echo "#$number was behind $base; rebased it, and CI will run on the new head."
    else
      git -C "$work" rebase --abort
      echo "#$number is behind $base and doesn't rebase cleanly; it needs updating by hand."
    fi
  fi
}

# Echoes one step summary line for a job, and appends it to the step summary.
summarise() {
  echo "$1"
  echo "$1" >>"$GITHUB_STEP_SUMMARY"
}

# Re-runs the failed jobs of run $RUN_ID when the run did not succeed, its attempt number is within the limit, and every job that did not succeed was lost to the runner. Sets run_succeeded, since the caller must not test the function's status in a condition, where errexit would be off for everything it runs.
rerun_lost_runners() {
  local run conclusion attempt jobs
  run=$(gh_read api "repos/$REPO/actions/runs/$RUN_ID")
  conclusion=$(jq -r '.conclusion' <<<"$run")
  run_succeeded=false
  if [ "$conclusion" = success ]; then
    run_succeeded=true
    return 0
  fi
  attempt=$(jq -r '.run_attempt' <<<"$run")
  if [ "$attempt" -gt "$RERUN_LOST_RUNNERS" ]; then
    summarise "Run $RUN_ID is $conclusion, and its attempt $attempt is past the limit of $RERUN_LOST_RUNNERS."
    return 0
  fi
  jobs=$(gh_read api "repos/$REPO/actions/runs/$RUN_ID/attempts/$attempt/jobs?per_page=100" --paginate --slurp |
    jq -c '[.[].jobs[] | select(.conclusion != null and (.conclusion | IN("success", "skipped", "neutral") | not)) | {id, name, conclusion}]')
  if [ "$(jq length <<<"$jobs")" = 0 ]; then
    summarise "Run $RUN_ID is $conclusion with no failed job, so there is nothing to re-run."
    return 0
  fi
  local all_lost=true job_id job_name job_conclusion messages
  local -a lost=() lines=()
  while IFS=$'\t' read -r job_id job_name job_conclusion; do
    messages=$(gh_read api "repos/$REPO/check-runs/$job_id/annotations")
    # A runner lost mid-job can be reported under any conclusion, so the annotation decides; a job that timed out with no runner-loss annotation is a timeout whether or not GitHub wrote one.
    if jq -e 'any(.[]; .message | test("^The self-hosted runner lost communication with the server"))' <<<"$messages" >/dev/null; then
      lines+=("- $job_name")
      lost+=(true)
    elif [ "$job_conclusion" = timed_out ] || jq -e 'any(.[]; .message | test("^The job has exceeded the maximum execution time"))' <<<"$messages" >/dev/null; then
      lines+=("- $job_name: left alone, it exceeded the maximum execution time")
      lost+=(false)
      all_lost=false
    else
      lines+=("- $job_name: left alone, it did not fail for want of its runner")
      lost+=(false)
      all_lost=false
    fi
  done < <(jq -r '.[] | [.id, .name, .conclusion] | @tsv' <<<"$jobs")
  # Re-running the failed jobs re-runs every one of them, so a job lost to its runner is only re-run when no other failed job stands in the way.
  local i
  for i in "${!lines[@]}"; do
    if [ "${lost[$i]}" = false ]; then
      summarise "${lines[$i]}"
    elif [ "$all_lost" = true ]; then
      summarise "${lines[$i]}: re-run, the runner was lost"
    else
      summarise "${lines[$i]}: left alone, another failed job was not lost to its runner"
    fi
  done
  if [ "$all_lost" = true ]; then
    gh api "repos/$REPO/actions/runs/$RUN_ID/rerun-failed-jobs" --method POST
    summarise "Re-ran the failed jobs of run $RUN_ID, attempt $attempt of $RERUN_LOST_RUNNERS."
  else
    summarise "Did not re-run run $RUN_ID."
  fi
  return 0
}

# Succeeds when the fetch of pull request $number's head into $work brought $HEAD_SHA. It does not when the branch was rewritten after the conditions were checked, and then $work is removed and the pull request is left to the run for its new head.
head_fetched() {
  ! git -C "$work" cat-file -e "${HEAD_SHA}^{commit}" 2>/dev/null || return 0
  summarise "#$number's head moved on after it was checked, so the run for its new head decides."
  rm -rf "$work"
  return 1
}

# The addresses in $RELEASE_AUTHORS.
release_authors=()
if [ -n "${RELEASE_FILES-}" ]; then
  while IFS= read -r line; do
    line=$(trim "$line")
    [ -z "$line" ] || release_authors+=("$line")
  done <<<"$(tr ',' '\n' <<<"$RELEASE_AUTHORS")"
  [ "${#release_authors[@]}" != 0 ] || fail "release-authors names no address."
fi

# Sets git_auth (leading options for git) and remote for the credential of a push: the fast-forward method's, or a linearised or rebased branch's.
if [ "${MERGE_METHOD-}" = fast-forward ] || [ "$THEN" = linearise ] || [ "$THEN" = rebase ]; then
  if [ -n "${SSH_KEY-}" ]; then
    key_file=$(mktemp)
    trap 'rm -f "$key_file"' EXIT
    chmod 600 "$key_file"
    printf '%s\n' "$SSH_KEY" >"$key_file"
    # ssh waits indefinitely on a connection that has gone quiet, so these limits end it and git_remote tries again, rather than the job running into its own timeout.
    ssh_command="ssh -i $key_file -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
    export GIT_SSH_COMMAND="$ssh_command"
    remote="git@github.com:$REPO.git"
    git_auth=()
  else
    remote="https://github.com/$REPO.git"
    basic=$(printf 'x-access-token:%s' "$MERGE_TOKEN" | base64 | tr -d '\n')
    git_auth=(-c "http.extraheader=AUTHORIZATION: basic $basic")
  fi
fi

# A run that did not succeed has nothing to merge, whatever was done about it. An event that names no run has none to re-run, and the conditions alone decide the merge.
if [ "${RERUN_LOST_RUNNERS:-0}" != 0 ] && [ -n "${RUN_ID-}" ]; then
  rerun_lost_runners
  [ "$run_succeeded" = true ] || exit 0
fi

# A push to the base branch moves every open pull request's base but changes no pull request's head, so rebase looks at all of them rather than at those with the triggering commit at their head.
if [ "$THEN" = rebase ]; then
  pulls=$(gh_read api "repos/$REPO/pulls" --paginate --jq '.[].number')
  if [ -z "$pulls" ]; then
    echo "No open pull request."
    exit 0
  fi
else
  pulls=$(gh_read api "repos/$REPO/commits/$HEAD_SHA/pulls" --jq '.[] | select(.state == "open") | .number')
  if [ -z "$pulls" ]; then
    echo "No open pull request has $HEAD_SHA at its head."
    exit 0
  fi
fi

for number in $pulls; do
  pr=$(gh_read pr view "$number" --repo "$REPO" --json headRefOid,headRefName,isCrossRepository,isDraft,labels,baseRefName,author,latestReviews)
  if [ "$THEN" = rebase ]; then
    # The conditions and the lease below are about the head the pull request has now.
    HEAD_SHA=$(jq -r '.headRefOid' <<<"$pr")
  elif [ "$(jq -r '.headRefOid' <<<"$pr")" != "$HEAD_SHA" ]; then
    echo "#$number has moved on from $HEAD_SHA; its own CI run decides."
    continue
  fi
  reason=""
  met=true
  for condition in "${conditions[@]}"; do
    if ! holds "$condition" "$number" "$pr"; then
      echo "#$number $reason."
      met=false
      break
    fi
  done
  [ "$met" = true ] || continue

  if [ "$THEN" = linearise ]; then
    base=$(jq -r '.baseRefName' <<<"$pr")
    head_ref=$(jq -r '.headRefName' <<<"$pr")
    if [ "$(jq -r '.isCrossRepository' <<<"$pr")" = "true" ]; then
      echo "#$number comes from a fork, so its branch can't be rewritten."
      continue
    fi
    work=$(mktemp -d)
    git -C "$work" init -q
    git_remote fetch -q "$remote" "refs/pull/$number/head" "refs/heads/$base:refs/remotes/base"
    head_fetched || continue
    if [ -z "$(git -C "$work" rev-list --merges "refs/remotes/base..$HEAD_SHA")" ]; then
      echo "#$number has no merge commits."
    else
      # A rebase drops the merge commits and replays the rest, so a conflict resolved inside a merge would be lost. The branch is rewritten only when the result has the tree merging the head into the base would give, which is the proof that nothing the merge commits carried was lost.
      if merged=$(git -C "$work" merge-tree --write-tree refs/remotes/base "$HEAD_SHA") &&
        git -C "$work" checkout -q --detach "$HEAD_SHA" &&
        git -C "$work" "${identity[@]}" rebase -q refs/remotes/base &&
        [ "$(git -C "$work" rev-parse 'HEAD^{tree}')" = "$merged" ]; then
        git_remote push -q "$remote" "HEAD:refs/heads/$head_ref" "--force-with-lease=refs/heads/$head_ref:$HEAD_SHA"
        echo "#$number had merge commits; rebased it onto $base, and CI will run on the new head."
      else
        git -C "$work" rebase --abort 2>/dev/null || true
        echo "#$number has merge commits that can't be dropped without changing its content; rebase it onto $base by hand."
      fi
    fi
    rm -rf "$work"
    continue
  fi

  if [ "$THEN" = rebase ]; then
    base=$(jq -r '.baseRefName' <<<"$pr")
    head_ref=$(jq -r '.headRefName' <<<"$pr")
    if [ "$(jq -r '.isCrossRepository' <<<"$pr")" = "true" ]; then
      echo "#$number comes from a fork, so its branch can't be rewritten."
      continue
    fi
    work=$(mktemp -d)
    git -C "$work" init -q
    git_remote fetch -q "$remote" "refs/pull/$number/head" "refs/heads/$base:refs/remotes/base"
    head_fetched || continue
    # A branch that contains its base would come out of a rebase unchanged, whether or not the conditions include behind.
    if is_ancestor refs/remotes/base "$HEAD_SHA"; then
      echo "#$number isn't behind $base."
    # A rebase drops merge commits, and a conflict resolved inside one would be lost; linearise is the effect that proves nothing is.
    elif [ -n "$(git -C "$work" rev-list --merges "refs/remotes/base..$HEAD_SHA")" ]; then
      echo "#$number has merge commits, which a rebase would drop; linearise it first."
    else
      git -C "$work" checkout -q --detach "$HEAD_SHA"
      if git -C "$work" "${identity[@]}" rebase -q refs/remotes/base; then
        git_remote push -q "$remote" "HEAD:refs/heads/$head_ref" "--force-with-lease=refs/heads/$head_ref:$HEAD_SHA"
        echo "#$number was behind $base; rebased it, and CI will run on the new head."
      else
        git -C "$work" rebase --abort 2>/dev/null || true
        echo "#$number doesn't rebase cleanly onto $base; it needs updating by hand."
      fi
    fi
    rm -rf "$work"
    continue
  fi

  if [ "$THEN" = ready ]; then
    # gh pr ready has no head-commit pin, unlike the merge; a pull request readied wrongly is undone with gh pr ready --undo.
    if [ "$(jq -r '.isDraft' <<<"$pr")" = false ]; then
      echo "#$number is already ready for review."
    else
      GH_TOKEN="$MERGE_TOKEN" gh pr ready "$number" --repo "$REPO"
      echo "Marked #$number ready for review."
    fi
    continue
  fi

  if [ "$MERGE_METHOD" = fast-forward ]; then
    base=$(jq -r '.baseRefName' <<<"$pr")
    head_ref=$(jq -r '.headRefName' <<<"$pr")
    work=$(mktemp -d)
    git -C "$work" init -q
    git_remote fetch -q "$remote" "refs/pull/$number/head" "refs/heads/$base:refs/remotes/base"
    head_fetched || continue
    # The push puts the head's own commits on the base branch, merge commits included, so they are kept only when allow-merge-commits says they belong there (a subtree merge, say, whose merge commit is the content a rebase would lose).
    has_merge_commits=false
    if [ -n "$(git -C "$work" rev-list --merges "refs/remotes/base..$HEAD_SHA")" ]; then
      has_merge_commits=true
      if [ "${ALLOW_MERGE_COMMITS-false}" != true ]; then
        echo "#$number has merge commits, which fast-forwarding would put on $base; linearise it first, or set allow-merge-commits."
        rm -rf "$work"
        continue
      fi
    fi
    if ! git_remote push -q "$remote" "${HEAD_SHA}:refs/heads/$base"; then
      # A push fails for many reasons, so only the base as it is after the failure says whether this pull request is behind it.
      git_remote fetch -q "$remote" "+refs/heads/$base:refs/remotes/base"
      release_result=refused
      if is_ancestor "$HEAD_SHA" refs/remotes/base; then
        echo "#$number's head is already on $base."
        rm -rf "$work"
        continue
      elif is_ancestor refs/remotes/base "$HEAD_SHA"; then
        fail "#$number could not be pushed to $base, and it isn't behind $base; git's error is above."
      elif [ -n "${RELEASE_FILES-}" ]; then
        merge_over_releases
        case "$release_result" in
          merged) summarise "Merged #$number into $base over release commits only, so its checks were not run again." ;;
          landed) echo "#$number's rebased head is already on $base." ;;
          moved) summarise "#$number's head moved on after it was checked, so the run for its new head decides." ;;
          refused) summarise "#$number was not merged over release commits: $release_refusal." ;;
        esac
      fi
      if [ "$release_result" != refused ]; then
        :
      elif [ "${MERGE_BEHIND-}" = true ]; then
        merge_into_base
        case "$merge_result" in
          merged) echo "Merged #$number into $base with a merge commit, since it was behind; $base's own checks test the combined tree." ;;
          landed) echo "#$number's head is already on $base." ;;
          conflict)
            echo "#$number doesn't merge cleanly into $base."
            update_behind
            ;;
          raced)
            echo "$base kept moving while #$number was being merged into it."
            update_behind
            ;;
        esac
      else
        update_behind
      fi
      rm -rf "$work"
      continue
    fi
    rm -rf "$work"
  else
    GH_TOKEN="$MERGE_TOKEN" gh pr merge "$number" --repo "$REPO" "--$MERGE_METHOD" --match-head-commit "$HEAD_SHA"
  fi
  echo "Merged #$number."
done
