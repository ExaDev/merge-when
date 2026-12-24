#!/usr/bin/env bats

load helpers

HANDSHAKE='Get "https://api.github.com/repos/o/r/actions/runs/99": net/http: TLS handshake timeout'

merge() { run "$BATS_TEST_DIRNAME/../merge.sh"; }

@test "a read that lost its connection is tried again and the pull request is merged" {
  API_ERROR=$HANDSHAKE API_ERROR_TIMES=2 merge
  assert_success
  run cat "$MERGE_LOG"
  assert_output --partial "merge pr merge 7"
}

@test "a gateway error is tried again" {
  API_ERROR='gh: Server Error (HTTP 502)' API_ERROR_TIMES=1 merge
  assert_success
  grep -q '^merge ' "$MERGE_LOG"
}

@test "a connection that stays broken fails the run after the last try" {
  API_ERROR=$HANDSHAKE merge
  assert_failure
  assert_output --partial "TLS handshake timeout"
  [ "$(grep -c . "$BATS_TEST_TMPDIR/reads")" = 3 ]
}

@test "a refused read is not tried again" {
  API_ERROR='gh: Not Found (HTTP 404)' merge
  assert_failure
  [ "$(grep -c . "$BATS_TEST_TMPDIR/reads")" = 1 ]
}
