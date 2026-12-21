#!/usr/bin/env bats

load helpers

# A fast-forward with a deploy key, of a pull request whose base has moved on since its head was tested.
run_behind() { MERGE_METHOD=fast-forward MERGE_TOKEN= SSH_KEY=key BASE_MOVED=1 MERGE_BEHIND=true run "$BATS_TEST_DIRNAME/../merge.sh"; }
run_merge() { run "$BATS_TEST_DIRNAME/../merge.sh"; }

@test "merge-behind merges a green pull request that is behind its base with a merge commit of its tested head, without rebasing it" {
  UPDATE_BEHIND=true run_behind
  assert_success
  assert_output --partial "Merged #7 into main with a merge commit"
  run cat "$MERGE_LOG"
  assert_output --partial "commit-tree tree1 -p base1 -p abc -m Merge pull request #7 from topic"
  assert_output --partial "push git@github.com:o/r.git merge1:refs/heads/main"
  refute_output --partial "refs/heads/topic"
}

@test "merge-behind still fast-forwards a pull request that is not behind" {
  MERGE_METHOD=fast-forward MERGE_TOKEN= SSH_KEY=key MERGE_BEHIND=true run_merge
  assert_success
  run cat "$MERGE_LOG"
  assert_output --partial "push git@github.com:o/r.git abc:refs/heads/main"
  refute_output --partial "commit-tree"
}

@test "merge-behind rebases a pull request that does not merge cleanly, as update-behind does" {
  UPDATE_BEHIND=true MERGE_TREE_FAILS=1 run_behind
  assert_success
  assert_output --partial "doesn't merge cleanly into main"
  assert_output --partial "rebased it"
  run cat "$MERGE_LOG"
  refute_output --partial "commit-tree"
  assert_output --partial "HEAD:refs/heads/topic --force-with-lease=refs/heads/topic:abc"
}

@test "merge-behind without update-behind leaves a pull request that does not merge cleanly alone" {
  MERGE_TREE_FAILS=1 run_behind
  assert_success
  assert_output --partial "needs updating first"
  run cat "$MERGE_LOG"
  refute_output --partial "push "
}

@test "merge-behind merges a fork's pull request onto the base, as a fast-forward does, and never pushes to the fork" {
  UPDATE_BEHIND=true PR_FORK=true run_behind
  assert_success
  run cat "$MERGE_LOG"
  assert_output --partial "merge1:refs/heads/main"
  refute_output --partial "refs/heads/topic"
}

@test "merge-behind pushes nothing for a fork's pull request that does not merge cleanly" {
  UPDATE_BEHIND=true PR_FORK=true MERGE_TREE_FAILS=1 run_behind
  assert_success
  assert_output --partial "comes from a fork"
  run cat "$MERGE_LOG"
  refute_output --partial "push "
}

@test "merge-behind merges again onto a base that moved while the merge commit was being pushed" {
  UPDATE_BEHIND=true BASE_RACES=1 run_behind
  assert_success
  assert_output --partial "Merged #7 into main with a merge commit"
  run cat "$MERGE_LOG"
  assert_output --partial "commit-tree tree1 -p base1 -p abc"
  assert_output --partial "commit-tree tree1 -p base2 -p abc"
  refute_output --partial "refs/heads/topic"
}

@test "merge-behind rebases the pull request when the base keeps moving, so its own CI run tries again" {
  UPDATE_BEHIND=true BASE_RACES=3 run_behind
  assert_success
  assert_output --partial "rebased it"
  run cat "$MERGE_LOG"
  assert_output --partial "HEAD:refs/heads/topic --force-with-lease=refs/heads/topic:abc"
}

@test "merge-behind fails the run when the merge commit is refused although the base has not moved" {
  UPDATE_BEHIND=true PUSH_ERROR="ERROR: Permission to o/r.git denied to deploy key" run_behind
  assert_failure
  assert_output --partial "could not be pushed to main, which has not moved"
  run cat "$MERGE_LOG"
  refute_output --partial "refs/heads/topic"
}

@test "merge-behind keeps refusing a pull request with merge commits unless they are allowed" {
  MERGE_COMMITS=m1 run_behind
  assert_success
  assert_output --partial "linearise it first, or set allow-merge-commits"
  run cat "$MERGE_LOG"
  refute_output --partial "push "
}

@test "merge-behind is rejected outside merge-method fast-forward" {
  MERGE_METHOD=rebase MERGE_BEHIND=true run_merge
  assert_failure
  assert_output --partial "merge-behind is only used by merge-method fast-forward"
}

@test "merge-behind is rejected for then: ready, linearise and rebase" {
  for effect in ready linearise rebase; do
    THEN=$effect MERGE_METHOD= WHEN="label: automerge" MERGE_BEHIND=true run_merge
    assert_failure
    assert_output --partial "merge-behind is only used by then: merge with merge-method fast-forward"
  done
}
