# Shared setup for the merge.sh tests: fake `gh` and `git` executables that answer from the environment and record what would have been merged or pushed.

load "../node_modules/bats-support/load"
load "../node_modules/bats-assert/load"

setup() {
  export STUB_DIR="$BATS_TEST_TMPDIR/bin"
  export MERGE_LOG="$BATS_TEST_TMPDIR/merges"
  mkdir -p "$STUB_DIR"
  : >"$MERGE_LOG"
  install_stubs
  export PATH="$STUB_DIR:$PATH"

  export GH_TOKEN=read REPO=o/r HEAD_SHA=abc THEN=merge MERGE_METHOD=rebase MERGE_TOKEN=write
  export WHEN=$'label: automerge\ncheck: Required checks\nnot-draft\nthreads-resolved'
  unset SSH_KEY UPDATE_BEHIND MERGE_BEHIND RELEASE_FILES RELEASE_AUTHORS RELEASE_PUSHER BRANCH_TOKEN ALLOW_MERGE_COMMITS RERUN_LOST_RUNNERS RUN_ID
  unset BASE_MOVED HEAD_ON_BASE ANCESTRY_FAILS PUSH_ERROR PUSH_ERROR_TIMES FETCH_ERROR FETCH_ERROR_TIMES SSH_22_BLOCKED SSH_443_BLOCKED HEAD_GONE BASE_RACES MERGE_TREE_FAILS MERGE_COMMITS REBASE_FAILS MERGE_FAILS
  unset API_ERROR API_ERROR_TIMES
  export GITHUB_STEP_SUMMARY="$BATS_TEST_TMPDIR/summary"
  : >"$GITHUB_STEP_SUMMARY"
}

install_stubs() {
  cat >"$STUB_DIR/gh" <<'STUB'
#!/usr/bin/env bash
# API_ERROR fails every read with that stderr, every time or only the first API_ERROR_TIMES times.
if [ -n "${API_ERROR-}" ] && { [ "$1" = api ] || [ "$1 $2" = "pr view" ]; }; then
  echo read >>"$BATS_TEST_TMPDIR/reads"
  if [ -z "${API_ERROR_TIMES-}" ] || [ "$(grep -c . "$BATS_TEST_TMPDIR/reads")" -le "$API_ERROR_TIMES" ]; then
    echo "$API_ERROR" >&2
    exit 1
  fi
fi
case "$1 $2" in
  "api repos/"*"/actions/runs/"*"/rerun-failed-jobs") echo "rerun $2" >>"$MERGE_LOG" ;;
  "api repos/"*"/actions/runs/"*"/attempts/"*"/jobs"*) printf '[{"jobs":%s}]\n' "${RUN_JOBS-[]}" ;;
  "api repos/"*"/actions/runs/"*) echo "${RUN_JSON-{\"conclusion\":\"failure\",\"run_attempt\":1\}}" ;;
  "api repos/"*"/check-runs/"*"/annotations")
    job="${2%/annotations}"
    annotations="ANNOTATIONS_${job##*/}"
    echo "${!annotations-[]}"
    ;;
  "api repos/"*"/pulls") if [ -n "${OPEN_PULLS-7}" ]; then echo "${OPEN_PULLS-7}"; fi ;;
  "api repos/"*"/compare/"*) echo "${BEHIND_BY-0}" ;;
  "api repos/"*"/check-runs") echo "${CHECK_PASSED-1}" ;;
  "api graphql") echo "${UNRESOLVED-0}" ;;
  "pr view")
    printf '{"headRefOid":"%s","headRefName":"topic","baseRefName":"%s","isCrossRepository":%s,"isDraft":%s,"labels":[{"name":"%s"}],"author":{"login":"%s"},"latestReviews":%s}\n' \
      "${PR_HEAD-abc}" "${PR_BASE-main}" "${PR_FORK-false}" "${PR_DRAFT-false}" "${PR_LABEL-automerge}" "${PR_AUTHOR-someone}" "${PR_REVIEWS-[]}"
    ;;
  "pr merge") echo "merge $*" >>"$MERGE_LOG" ;;
  "pr ready") echo "ready $* with $GH_TOKEN" >>"$MERGE_LOG" ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
STUB
  # Records pushes. BASE_MOVED makes the base hold commits the head lacks, so a push of the head onto it is rejected as GitHub would; HEAD_ON_BASE makes the base already contain the head. A merge commit (merge1, from commit-tree) is pushed onto the base unless BASE_RACES is set: the first BASE_RACES such pushes are rejected and each moves the base on, which rev-parse of refs/remotes/base then reports (base1, base2 and so on). PUSH_ERROR and FETCH_ERROR fail that command with the given stderr, every time or only the first PUSH_ERROR_TIMES or FETCH_ERROR_TIMES times.
  cat >"$STUB_DIR/git" <<'STUB'
#!/usr/bin/env bash
shift 2 # -C <dir>
while [ "$1" = -c ]; do
  case "$2" in http.extraheader=*) echo "auth $2" >>"$MERGE_LOG" ;; esac
  shift 2
done
# Fails with stderr $2 while the command $1 has been tried no more than $3 times (always, when $3 is empty).
injected() {
  [ -n "$2" ] || return 0
  echo "attempt $1" >>"$MERGE_LOG"
  if [ -z "$3" ] || [ "$(grep -c "^attempt $1\$" "$MERGE_LOG")" -le "$3" ]; then
    printf '%s\nfatal: Could not read from remote repository.\n' "$2" >&2
    exit 128
  fi
}
[ -z "${GIT_SSH_COMMAND-}" ] || echo "ssh $GIT_SSH_COMMAND" >>"$MERGE_LOG"
# A fetch or push over SSH goes to port 443 when the ssh command says so and to port 22 otherwise. SSH_22_BLOCKED and SSH_443_BLOCKED time out every connection to that port.
if [ -n "${GIT_SSH_COMMAND-}" ] && { [ "$1" = fetch ] || [ "$1" = push ]; }; then
  port=22 blocked="${SSH_22_BLOCKED-}"
  if [[ "$GIT_SSH_COMMAND" == *"Port=443"* ]]; then port=443 blocked="${SSH_443_BLOCKED-}"; fi
  echo "route:$1:$port" >>"$MERGE_LOG"
  if [ -n "$blocked" ]; then
    printf 'ssh: connect to host github.com port %s: Connection timed out\nfatal: Could not read from remote repository.\n' "$port" >&2
    exit 128
  fi
fi
case "$1" in
  cat-file) if [ -n "${HEAD_GONE-}" ]; then exit 1; fi ;;
  init | checkout) ;;
  fetch) injected fetch "${FETCH_ERROR-}" "${FETCH_ERROR_TIMES-}" ;;
  rev-list) if [ -n "${MERGE_COMMITS-}" ]; then echo "$MERGE_COMMITS"; fi ;;
  merge-base)
    if [ -n "${ANCESTRY_FAILS-}" ]; then echo "fatal: Not a valid commit name" >&2; exit 128; fi
    if [ "$3" = refs/remotes/base ]; then [ -z "${BASE_MOVED-}" ] || exit 1; else [ -n "${HEAD_ON_BASE-}" ] || exit 1; fi
    ;;
  merge-tree) if [ -n "${MERGE_TREE_FAILS-}" ]; then exit 1; fi; echo "${MERGE_TREE-tree1}" ;;
  rev-parse)
    if [ "$2" = refs/remotes/base ]; then echo "base$(($(cat "$BATS_TEST_TMPDIR/base_moves" 2>/dev/null || echo 0) + 1))"; else echo "${REBASED_TREE-tree1}"; fi
    ;;
  commit-tree) echo "commit-tree ${*:2}" >>"$MERGE_LOG"; echo merge1 ;;
  rebase) if [ -n "${REBASE_FAILS-}" ] && [ "$2" != --abort ]; then exit 1; fi ;;
  merge) echo "merge ${*:2}" >>"$MERGE_LOG"; if [ -n "${MERGE_FAILS-}" ] && [ "$2" != --abort ]; then exit 1; fi ;;
  push)
    injected push "${PUSH_ERROR-}" "${PUSH_ERROR_TIMES-}"
    case "$*" in
      *" merge1:refs/heads/main")
        moves=$(cat "$BATS_TEST_TMPDIR/base_moves" 2>/dev/null || echo 0)
        if [ "$moves" -lt "${BASE_RACES-0}" ]; then
          echo $((moves + 1)) >"$BATS_TEST_TMPDIR/base_moves"
          echo " ! [rejected] merge1 -> main (fetch first)" >&2
          exit 1
        fi
        ;;
      *refs/heads/main) if [ -n "${BASE_MOVED-}" ]; then echo " ! [rejected] abc -> main (non-fast-forward)" >&2; exit 1; fi ;;
    esac
    echo "push ${*:3}" >>"$MERGE_LOG"
    ;;
  *) echo "unexpected git call: $*" >&2; exit 99 ;;
esac
STUB
  # The waits between transport attempts take no time here.
  printf '#!/usr/bin/env bash\n' >"$STUB_DIR/sleep"
  chmod +x "$STUB_DIR/gh" "$STUB_DIR/git" "$STUB_DIR/sleep"
}
