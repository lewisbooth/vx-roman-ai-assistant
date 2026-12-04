#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
[[ $IMAGE_REPOSITORY =~ ^[a-z0-9.-]+(:[0-9]+)?/([a-z0-9._-]+/)*[a-z0-9._-]+$ ]] || fail 'Set ROMAN_IMAGE_REPOSITORY to a registry host and untagged image path.'
registry=${IMAGE_REPOSITORY%%/*}
[[ $registry == *.* || $registry == *:* ]] || fail 'Set a fully qualified registry host.'
[[ $SHOPIFY_CONFIG =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ && $SHOPIFY_CONFIG != local && $SHOPIFY_API_KEY =~ ^[a-fA-F0-9]{32}$ ]] || fail 'Configure the hosted environment Shopify config name and API key.'
[[ ${SHOPIFY_CONFIG_SHA256:-} =~ ^[a-f0-9]{64}$ ]] || fail 'Set ROMAN_SHOPIFY_CONFIG_SHA256 to the approved lowercase SHA-256 of the named app configuration.'
[[ $SHOPIFY_VERSION =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail 'Invalid Shopify release version.'
[[ $EVIDENCE_URL =~ ^https://[^[:space:]]+$ ]] || fail 'Supply the HTTPS release evidence record.'
: "${REGISTRY_USERNAME:?Missing registry username}"
: "${REGISTRY_PASSWORD:?Missing registry password}"

cd "$RUNNER_TEMP/roman-release"
digest=$(skopeo inspect --format '{{.Digest}}' "oci-archive:$PWD/admin.oci.tar")
[[ $digest == "$IMAGE_DIGEST" ]] || fail 'OCI archive does not match the selected manifest digest.'
auth=$(mktemp -d)
trap 'rm -f "$auth/auth.json"; rmdir "$auth"' EXIT
printf '%s' "$REGISTRY_PASSWORD" | skopeo login --authfile "$auth/auth.json" \
  --username "$REGISTRY_USERNAME" --password-stdin "$registry"
tag="sha256-${digest#sha256:}"
skopeo copy --authfile "$auth/auth.json" --preserve-digests "oci-archive:$PWD/admin.oci.tar" "docker://$IMAGE_REPOSITORY:$tag"
reference="$IMAGE_REPOSITORY@$digest"
published=$(skopeo inspect --authfile "$auth/auth.json" --format '{{.Digest}}' "docker://$reference")
[[ $published == "$digest" ]] || fail 'Registry digest verification failed.'

jq --arg environment "$TARGET_ENVIRONMENT" --arg image "$reference" --arg config "$SHOPIFY_CONFIG" \
  --arg config_sha256 "$SHOPIFY_CONFIG_SHA256" \
  --arg registration "$SHOPIFY_API_KEY" --arg version "$SHOPIFY_VERSION" --arg record "$EVIDENCE_URL" \
  --arg previous "$PREVIOUS_RUN" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" \
  '. + {environment:$environment, image:$image, shopifyConfig:$config, shopifyConfigSha256:$config_sha256, shopifyRegistration:$registration,
    intendedShopifyVersion:$version, evidenceUrl:$record, previousEnvironmentRun:$previous,
    promotionRunId:$run, promotionRunAttempt:$attempt, status:"artifacts-prepared"}' release.json > promotion.json
printf 'Prepared %s with storefront %s for Shopify config %s (%s), intended version %s.\n' \
  "$reference" "$(jq -r .storefrontSha256 release.json)" "$SHOPIFY_CONFIG" "$SHOPIFY_CONFIG_SHA256" "$SHOPIFY_VERSION" >>"$GITHUB_STEP_SUMMARY"
