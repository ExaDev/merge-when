#!/usr/bin/env bats

# What release-files accepts is a question about commits, so these tests run the real git against a bare repository standing in for GitHub, with only gh faked.

load helpers

LIST=scripts/release-version-files.txt
BOT=release-bot@example.com
CHECKSUM_BOT=checksum-bot@example.com

setup_file() { REAL_GIT=$(command -v git) && export REAL_GIT; }

# Commits everything in the working copy as author $1 and committer $2 with message $3.
commit() {
  "$REAL_GIT" -C "$SRC" add --all
  GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL="$1" GIT_COMMITTER_NAME=c GIT_COMMITTER_EMAIL="$2" "$REAL_GIT" -C "$SRC" commit -q --allow-empty -m "$3"
}

# Pushes the working copy's main to GitHub as login $1, as one push, and records it in the activity log.
push_main() {
  local before after
  before=$(on_github main)
  "$REAL_GIT" -C "$SRC" push -q "$GITHUB" main
  after=$(on_github main)
  jq -c --arg b "$before" --arg a "$after" --arg l "$1" '. + [{before: $b, after: $a, activity_type: "push", actor: {login: $l}}]' "$ACTIVITY" >"$ACTIVITY.new"
  mv "$ACTIVITY.new" "$ACTIVITY"
}

on_github() { "$REAL_GIT" -C "$GITHUB" rev-parse "refs/heads/$1"; }

write() { mkdir -p "$(dirname "$SRC/$1")" && printf '%s\n' "$2" >"$SRC/$1"; }

# The two commits a release makes: the version bump and, later, the checksum of what it built.
release() {
  write version.txt "$1"
  write CHANGELOG.md "$1"
  commit "$BOT" "$BOT" "chore(release): $1 [skip ci]"
  push_main 'github-actions[bot]'
  write checksum.txt "sum of $1"
  commit "$CHECKSUM_BOT" "$CHECKSUM_BOT" "chore(release): set the checksum of $1 [skip ci]"
  push_main 'github-actions[bot]'
}

# Puts one more commit on main, which writes file $1. Its author $2, committer $3 and pusher $4 are the release automation unless given.
gain() {
  write "$1" gained
  commit "${2-$BOT}" "${3-$BOT}" "chore(release): gained"
  push_main "${4-github-actions[bot]}"
}

setup() {
  export STUB_DIR="$BATS_TEST_TMPDIR/bin" MERGE_LOG="$BATS_TEST_TMPDIR/merges"
  export GITHUB="$BATS_TEST_TMPDIR/github.git" SRC="$BATS_TEST_TMPDIR/src" ACTIVITY="$BATS_TEST_TMPDIR/activity"
  export GIT_CONFIG_GLOBAL="$BATS_TEST_TMPDIR/gitconfig" GIT_CONFIG_NOSYSTEM=1
  export GITHUB_STEP_SUMMARY="$BATS_TEST_TMPDIR/summary"
  mkdir -p "$STUB_DIR"
  : >"$MERGE_LOG"
  : >"$GITHUB_STEP_SUMMARY"
  echo '[]' >"$ACTIVITY"
  install_stubs
  mv "$STUB_DIR/gh" "$STUB_DIR/gh-common"
  cat >"$STUB_DIR/gh" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
  "api repos/o/r/activity?ref=refs/heads/main&"*) cat "$ACTIVITY" ;;
  *) exec gh-common "$@" ;;
esac
STUB
  # Runs the real git and logs each push with the remote it went to. BEFORE_BASE_PUSH is evaluated once, just before a rebased commit is pushed to main; BRANCH_REFUSED refuses every push made with GITHUB_TOKEN, and BASE_REFUSED every push of a rebased commit to main.
  cat >"$STUB_DIR/git" <<'STUB'
#!/usr/bin/env bash
case " $* " in
  *" push "*)
    log="push"
    for arg in "$@"; do case "$arg" in https://* | git@* | *:refs/heads/*) log="$log $arg" ;; esac; done
    echo "$log" >>"$MERGE_LOG"
    case "$log" in
      *"https://github.com/"*) if [ -n "${BRANCH_REFUSED-}" ]; then echo "refusing to allow a GitHub App to update workflow" >&2; exit 1; fi ;;
      *" $HEAD_SHA:refs/heads/main") ;;
      *":refs/heads/main")
        if [ -n "${BASE_REFUSED-}" ]; then echo "protected branch hook declined" >&2; exit 1; fi
        if [ -n "${BEFORE_BASE_PUSH-}" ] && [ ! -e "$MERGE_LOG.raced" ]; then : >"$MERGE_LOG.raced"; (eval "$BEFORE_BASE_PUSH") >&2; fi
        ;;
    esac
    ;;
esac
exec "$REAL_GIT" "$@"
STUB
  chmod +x "$STUB_DIR/gh" "$STUB_DIR/git"

  "$REAL_GIT" init -q --bare "$GITHUB"
  "$REAL_GIT" config --global "url.$GITHUB.insteadOf" git@github.com:o/r.git
  "$REAL_GIT" config --global --add "url.$GITHUB.insteadOf" https://github.com/o/r.git
  "$REAL_GIT" init -q -b main "$SRC"
  write "$LIST" $'# what a release rewrites\n\n  version.txt\nchecksum.txt'
  write version.txt 1
  write checksum.txt "sum of 1"
  write CHANGELOG.md 1
  write app.txt app
  commit dev@example.com dev@example.com "feat: app"
  "$REAL_GIT" -C "$SRC" push -q "$GITHUB" main
  export PATH="$STUB_DIR:$PATH"
  export GH_TOKEN=read REPO=o/r THEN=merge MERGE_METHOD=fast-forward SSH_KEY=key UPDATE_BEHIND=true
  export WHEN=$'label: automerge\ncheck: Required checks'
  export RELEASE_FILES=$LIST RELEASE_AUTHORS="$BOT, $CHECKSUM_BOT" RELEASE_PUSHER='github-actions[bot]' BRANCH_TOKEN=job
  unset MERGE_TOKEN MERGE_BEHIND ALLOW_MERGE_COMMITS RERUN_LOST_RUNNERS
  propose
}

# Opens pull request 7 from the tip of main with two commits.
propose() {
  "$REAL_GIT" -C "$SRC" checkout -q -B topic main
  write other.txt other
  commit dev@example.com dev@example.com "feat: first"
  write feature.txt feature
  commit dev@example.com dev@example.com "feat: second"
  publish_topic
}

# Adds a commit to the pull request that writes $2 to file $1.
amend_proposal() {
  "$REAL_GIT" -C "$SRC" checkout -q topic
  write "$1" "$2"
  commit dev@example.com dev@example.com "feat: third"
  publish_topic
}

publish_topic() {
  HEAD_SHA=$("$REAL_GIT" -C "$SRC" rev-parse topic)
  export HEAD_SHA PR_HEAD="$HEAD_SHA"
  "$REAL_GIT" -C "$SRC" push -qf "$GITHUB" topic topic:refs/pull/7/head
  "$REAL_GIT" -C "$SRC" checkout -q main
}

run_merge() {
  MAIN_BEFORE=$(on_github main)
  run "$BATS_TEST_DIRNAME/../merge.sh"
}

# Runs the merge with the shell code $1, which can use the functions above, evaluated between the judging of the base and the push to it.
run_merge_while() {
  BEFORE_BASE_PUSH="BOT=$BOT; $(declare -f commit push_main on_github write gain); $1" run_merge
}

# Main is as it was, and the pull request was rebased for its checks to run again.
assert_left_to_update_behind() {
  assert_success
  assert_output --partial "was not merged over release commits: $1"
  assert_output --partial "rebased it, and CI will run on the new head"
  assert_equal "$(on_github main)" "$MAIN_BEFORE"
  # The push that starts CI is not made with GITHUB_TOKEN.
  run tail -n 1 "$MERGE_LOG"
  assert_output --regexp '^push git@github.com:o/r.git .*:refs/heads/topic'
}

@test "a pull request behind by the commits of a release is merged without its checks running again, and the base stays linear" {
  release 2
  run_merge
  assert_success
  assert_output --partial "Merged #7 into main over release commits only"
  assert_equal "$(on_github main~2)" "$MAIN_BEFORE"
  assert_equal "$(on_github topic)" "$(on_github main)"
  assert_equal "$("$REAL_GIT" -C "$GITHUB" rev-list --merges main)" ""
  # What lands is the tested tree with the release's edits.
  run "$REAL_GIT" -C "$GITHUB" diff --name-only "$HEAD_SHA" main
  assert_output $'CHANGELOG.md\nchecksum.txt\nversion.txt'
  # GITHUB_TOKEN moves the branch first, since GitHub marks the pull request merged when its head reaches the base; the deploy key then pushes the base, which starts its workflows.
  run tail -n 2 "$MERGE_LOG"
  assert_line --index 0 --regexp '^push https://github.com/o/r.git .*:refs/heads/topic$'
  assert_line --index 1 --regexp '^push git@github.com:o/r.git .*:refs/heads/main$'
}

@test "the commits of several releases are merged over too" {
  release 2
  release 3
  run_merge
  assert_success
  assert_output --partial "over release commits only"
}

@test "without release-files a pull request behind by a release is rebased for its checks to run again" {
  release 2
  unset RELEASE_FILES RELEASE_AUTHORS
  run_merge
  assert_success
  assert_output --partial "rebased it, and CI will run on the new head"
  refute_output --partial "over release commits"
  assert_equal "$(on_github main)" "$MAIN_BEFORE"
}

@test "a gained commit that touches a file the list lacks is refused, although the release automation made it" {
  release 2
  gain app.txt
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE changes app.txt"
}

@test "a gained commit that touches a listed file and another one is refused" {
  write app.txt changed
  gain version.txt
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE changes app.txt"
}

@test "a gained change to another file is refused although a later commit reverts it" {
  gain app.txt
  local culprit
  culprit=$(on_github main)
  write app.txt app
  write version.txt 2
  commit "$BOT" "$BOT" "chore(release): 2"
  push_main 'github-actions[bot]'
  assert_equal "$("$REAL_GIT" -C "$GITHUB" diff --name-only main~2 main)" version.txt
  run_merge
  assert_left_to_update_behind ""
  assert_regex "$(cat "$GITHUB_STEP_SUMMARY")" "($culprit|$MAIN_BEFORE) changes app.txt"
}

@test "a gained commit authored by anyone else is refused" {
  release 2
  gain version.txt dev@example.com "$BOT"
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE is by <dev@example.com>"
}

@test "a gained commit committed by anyone else is refused" {
  release 2
  gain version.txt "$BOT" dev@example.com
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE is by <dev@example.com>"
}

@test "a gained commit with no author address is refused" {
  gain version.txt "" "$BOT"
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE is by <>"
}

@test "a gained commit that carries the release automation's address but was pushed by someone else is refused" {
  release 2
  gain version.txt "$BOT" "$BOT" dev
  run_merge
  assert_left_to_update_behind "GitHub has no record of github-actions[bot] pushing $MAIN_BEFORE"
}

@test "a release commit pushed along with another commit is refused" {
  write version.txt 2
  commit "$BOT" "$BOT" "chore(release): 2"
  gain checksum.txt
  run_merge
  assert_left_to_update_behind "GitHub has no record"
}

@test "an ordinary commit under the release commits is refused" {
  gain app.txt dev@example.com dev@example.com dev
  local culprit
  culprit=$(on_github main)
  release 2
  run_merge
  assert_left_to_update_behind "$culprit is by <dev@example.com>"
}

@test "a gained merge commit is refused" {
  "$REAL_GIT" -C "$SRC" checkout -q -b side
  write version.txt 2
  commit "$BOT" "$BOT" "chore(release): 2"
  "$REAL_GIT" -C "$SRC" checkout -q main
  GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL="$BOT" GIT_COMMITTER_NAME=c GIT_COMMITTER_EMAIL="$BOT" "$REAL_GIT" -C "$SRC" merge -q --no-ff -m merge side
  push_main 'github-actions[bot]'
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE does not have exactly one parent"
}

@test "a gained commit that changes nothing is refused" {
  commit "$BOT" "$BOT" "chore(release): nothing"
  push_main 'github-actions[bot]'
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE changes no file"
}

@test "a gained commit that deletes a listed file is refused" {
  rm "$SRC/version.txt"
  commit "$BOT" "$BOT" "chore(release): 2"
  push_main 'github-actions[bot]'
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE does more to version.txt than edit it"
}

@test "a gained commit that makes a listed file executable is refused" {
  chmod +x "$SRC/version.txt"
  gain version.txt
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE does more to version.txt than edit it"
}

@test "a gained commit that changes the list itself is refused" {
  gain "$LIST"
  run_merge
  assert_left_to_update_behind "$MAIN_BEFORE changes $LIST"
}

@test "a pull request that changes the list is refused, and what it lists counts for nothing" {
  amend_proposal "$LIST" $'version.txt\nchecksum.txt\napp.txt'
  release 2
  run_merge
  assert_left_to_update_behind "the pull request changes $LIST"
}

@test "a pull request that changes a file the release changed is refused, although the two merge cleanly" {
  write version.txt $'a\nb\nc\nd\ne\nf\n1'
  commit dev@example.com dev@example.com "build: more in version.txt"
  push_main dev
  propose
  amend_proposal version.txt $'A\nb\nc\nd\ne\nf\n1'
  write version.txt $'a\nb\nc\nd\ne\nf\n2'
  commit "$BOT" "$BOT" "chore(release): 2"
  push_main 'github-actions[bot]'
  run_merge
  assert_left_to_update_behind "it changes a file that the releases changed too"
}

@test "a base without the list is refused" {
  release 2
  RELEASE_FILES=missing.txt run_merge
  assert_left_to_update_behind "main has no missing.txt"
}

@test "a list that names no file is refused" {
  write "$LIST" "# nothing"
  commit dev@example.com dev@example.com "build: empty the list"
  push_main dev
  propose
  gain CHANGELOG.md
  run_merge
  assert_left_to_update_behind "$LIST lists no file"
}

@test "a fork's pull request is left alone" {
  release 2
  PR_FORK=true run_merge
  assert_success
  assert_output --partial "it comes from a fork"
  assert_equal "$(on_github main)" "$MAIN_BEFORE"
  assert_equal "$(on_github topic)" "$HEAD_SHA"
}

@test "a pull request with merge commits is refused, since a rebase would drop them" {
  "$REAL_GIT" -C "$SRC" checkout -q -b side
  write side.txt side
  commit dev@example.com dev@example.com "feat: side"
  "$REAL_GIT" -C "$SRC" checkout -q topic
  "$REAL_GIT" -C "$SRC" -c user.name=d -c user.email=dev@example.com merge -q --no-ff -m merge side
  publish_topic
  release 2
  ALLOW_MERGE_COMMITS=true run_merge
  assert_success
  assert_output --partial "it has merge commits"
  assert_equal "$(on_github main)" "$MAIN_BEFORE"
}

@test "a base that gains another release commit during the merge is judged again and merged over" {
  release 2
  run_merge_while "gain version.txt"
  assert_success
  assert_output --partial "judging it again"
  assert_output --partial "over release commits only"
  assert_equal "$(on_github main~3)" "$MAIN_BEFORE"
  assert_equal "$(on_github topic)" "$(on_github main)"
}

@test "a base that gains an ordinary commit during the merge is not merged over, and the branch goes back to the tested head" {
  release 2
  unset UPDATE_BEHIND
  run_merge_while "gain app.txt dev@example.com dev@example.com dev"
  assert_success
  assert_output --partial "judging it again"
  assert_output --partial "is by <dev@example.com>"
  assert_equal "$(on_github main~1)" "$MAIN_BEFORE"
  assert_equal "$(on_github topic)" "$HEAD_SHA"
}

@test "a push someone makes to the branch during the merge is kept" {
  release 2
  run_merge_while "gain app.txt dev@example.com dev@example.com dev; \"$REAL_GIT\" -C \"$SRC\" push -qf \"$GITHUB\" main~1:refs/heads/topic"
  assert_success
  assert_output --partial "head moved on after it was checked"
  assert_equal "$(on_github topic)" "$MAIN_BEFORE"
  assert_equal "$(on_github main~1)" "$MAIN_BEFORE"
}

@test "a base that refuses the push without having moved fails the run, with the branch back at the tested head" {
  release 2
  BASE_REFUSED=1 run_merge
  assert_failure
  assert_output --partial "could not be pushed to main, which has not moved"
  assert_equal "$(on_github topic)" "$HEAD_SHA"
  assert_equal "$(on_github main)" "$MAIN_BEFORE"
}

@test "a branch that GITHUB_TOKEN may not move is left to update-behind" {
  release 2
  BRANCH_REFUSED=1 run_merge
  assert_left_to_update_behind "GITHUB_TOKEN could not move its branch"
}

@test "a pull request behind by release commits is merged over them in preference to a merge commit" {
  release 2
  MERGE_BEHIND=true run_merge
  assert_success
  assert_output --partial "over release commits only"
  assert_equal "$("$REAL_GIT" -C "$GITHUB" rev-list --merges main)" ""
}

@test "release-files needs release-authors, release-pusher and the job's token" {
  RELEASE_AUTHORS="" run_merge
  assert_failure
  assert_output --partial "release-files needs release-authors"
  RELEASE_AUTHORS=" , " run_merge
  assert_failure
  assert_output --partial "release-authors names no address"
  RELEASE_PUSHER="" run_merge
  assert_failure
  assert_output --partial "release-files needs release-pusher"
  BRANCH_TOKEN="" run_merge
  assert_failure
  assert_output --partial "release-files needs the job's GITHUB_TOKEN"
  RELEASE_FILES="" run_merge
  assert_failure
  assert_output --partial "release-authors is only used with release-files"
}

@test "release-files is rejected outside then: merge with merge-method fast-forward" {
  MERGE_METHOD=rebase MERGE_TOKEN=write SSH_KEY="" run_merge
  assert_failure
  assert_output --partial "release-files is only used by merge-method fast-forward"
  for effect in ready linearise rebase; do
    THEN=$effect MERGE_METHOD="" UPDATE_BEHIND=false MERGE_TOKEN=write SSH_KEY="" run_merge
    assert_failure
    assert_output --partial "release-files is only used by then: merge with merge-method fast-forward"
  done
}
