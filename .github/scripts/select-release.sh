#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
[[ $CI_RUN =~ ^[1-9][0-9]*$ ]] || fail 'Invalid CI run ID.'
[[ $IMAGE_DIGEST =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Invalid image digest.'
case "$TARGET_ENVIRONMENT" in
  dev) previous= ;;
  sit) previous=dev ;;
  production) previous=sit ;;
  *) fail 'Unknown release environment.' ;;
esac

# Both the workflow identity and the event matter. Pull-request artifacts never enter promotion.
verified_run() {
  gh api "repos/$GITHUB_REPOSITORY/actions/runs/$1" |
    jq -ce --arg branch "$DEFAULT_BRANCH" --arg repo "$GITHUB_REPOSITORY" \
      --arg workflow ".github/workflows/$2.yml" --arg event "$3" \
      'select(.conclusion == "success" and .head_branch == $branch and .path == $workflow
        and .head_repository.full_name == $repo and .event == $event)'
}

run=$(verified_run "$CI_RUN" ci push) || fail 'The selected CI run did not pass on the default branch.'
attempt=$(jq -er .run_attempt <<<"$run")
source_commit=$(jq -er .head_sha <<<"$run")
destination="$RUNNER_TEMP/roman-release"
gh run download "$CI_RUN" --repo "$GITHUB_REPOSITORY" --dir "$destination" --name "roman-release-$CI_RUN-$attempt"
cd "$destination"
jq -e --arg source "$source_commit" --arg ci "$CI_RUN" --arg attempt "$attempt" --arg digest "$IMAGE_DIGEST" \
  '.sourceCommit == $source and .ciRunId == $ci and .ciRunAttempt == $attempt and .imageDigest == $digest' release.json >/dev/null
storefront=$(jq -er '.storefrontSha256 | select(test("^[a-f0-9]{64}$"))' release.json)
printf '%s  storefront.tar.gz\n' "$storefront" | sha256sum --check --strict
test -s scan.json
test -s sbom.spdx.json

if [[ -n $previous ]]; then
  [[ $PREVIOUS_RUN =~ ^[1-9][0-9]*$ ]] || fail "A successful $previous promotion run is required."
  prior=$(verified_run "$PREVIOUS_RUN" promote workflow_dispatch) || fail 'Invalid previous promotion.'
  prior_attempt=$(jq -er .run_attempt <<<"$prior")
  gh run download "$PREVIOUS_RUN" --repo "$GITHUB_REPOSITORY" --dir "$RUNNER_TEMP/prior" \
    --name "roman-promotion-$PREVIOUS_RUN-$prior_attempt"
  jq -e --arg previous "$previous" --arg digest "$IMAGE_DIGEST" --arg storefront "$storefront" \
    --arg source "$source_commit" --arg ci "$CI_RUN" --arg attempt "$attempt" \
    '.environment == $previous and .imageDigest == $digest and .storefrontSha256 == $storefront
      and .sourceCommit == $source and .ciRunId == $ci and .ciRunAttempt == $attempt' \
    "$RUNNER_TEMP/prior/promotion.json" >/dev/null || fail 'The previous environment selected a different release pair.'
elif [[ -n $PREVIOUS_RUN ]]; then
  fail 'The dev environment has no preceding promotion.'
fi
