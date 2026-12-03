#!/usr/bin/env bash
set -euo pipefail

script=$(cd "$(dirname "$0")" && pwd)/select-release.sh
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export RUNNER_TEMP="$root/run" DEFAULT_BRANCH=main GITHUB_REPOSITORY=test/roman
export CI_RUN=12 PREVIOUS_RUN=34 TARGET_ENVIRONMENT=production
IMAGE_DIGEST="sha256:$(printf '%064d' 7)"
export IMAGE_DIGEST
export FIXTURES="$root/fixtures"
mkdir -p "$root/bin" "$FIXTURES"/{ci,prior}
export PATH="$root/bin:$PATH"
# gh is the remote boundary. Everything downstream reads real files and runs jq and sha256sum.
cat > "$root/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ $1 == api ]]; then
  cat "$FIXTURES/${2##*/}.json"
else
  [[ $1 == run && $2 == download && $4 == --repo && $5 == "$GITHUB_REPOSITORY" && $6 == --dir && $8 == --name ]]
  case "$3,$9" in
    12,roman-release-12-1) source=ci ;;
    34,roman-promotion-34-1) source=prior ;;
    *) exit 1 ;;
  esac
  mkdir -p "$7"
  cp "$FIXTURES/$source/"* "$7/"
fi
MOCK
chmod +x "$root/bin/gh"
printf 'storefront fixture' > "$FIXTURES/ci/storefront.tar.gz"
echo '{}' > "$FIXTURES/ci/scan.json"
echo '{}' > "$FIXTURES/ci/sbom.spdx.json"
hash=$(sha256sum "$FIXTURES/ci/storefront.tar.gz" | cut -d' ' -f1)
jq -n --arg digest "$IMAGE_DIGEST" --arg hash "$hash" \
  '{sourceCommit:"a",ciRunId:"12",ciRunAttempt:"1",imageDigest:$digest,storefrontSha256:$hash}' > "$FIXTURES/ci/release.json"
jq '. + {environment:"sit"}' "$FIXTURES/ci/release.json" > "$FIXTURES/prior/promotion.json"
jq -n '{conclusion:"success",head_branch:"main",head_sha:"a",head_repository:{full_name:"test/roman"},
  path:".github/workflows/ci.yml",event:"push",run_attempt:1}' > "$FIXTURES/12.json"
jq '. + {path:".github/workflows/promote.yml",event:"workflow_dispatch"}' "$FIXTURES/12.json" > "$FIXTURES/34.json"

bash "$script"
TARGET_ENVIRONMENT=dev PREVIOUS_RUN='' bash "$script"
reject() {
  if "$@" >/dev/null 2>&1; then echo 'Expected selection to reject this release.' >&2; exit 1; fi
}
reject env PREVIOUS_RUN='' bash "$script"
reject env TARGET_ENVIRONMENT=sit bash "$script"
reject env IMAGE_DIGEST="sha256:$(printf '%064d' 8)" bash "$script"
for change in '.event="pull_request"' '.conclusion="failure"' '.head_branch="other"' '.path=".github/workflows/other.yml"' '.head_repository.full_name="fork/roman"'; do
  cp "$FIXTURES/12.json" "$root/valid.json"
  jq "$change" "$root/valid.json" > "$FIXTURES/12.json"
  reject bash "$script"
  cp "$root/valid.json" "$FIXTURES/12.json"
done
echo changed >> "$FIXTURES/ci/storefront.tar.gz"
reject bash "$script"
