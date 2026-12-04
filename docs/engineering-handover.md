# Roman engineering handover

Roman has two releases. Shopify serves the theme extension and the customer application. The application host runs the merchant dashboard, the customer API and the workers. All backend instances for one environment use the same Azure SQL database and private Blob container. Keep dev, SIT and production data, secrets and Shopify registrations isolated. The two existing development shops are the only authorized storefronts. Enabling another store is a separate authorization change.

## Implementation and promotion phases

| Phase | Owner | Exit criterion |
| --- | --- | --- |
| 1. Protect spend and admissions | Service owner and backend team | SQL enforces the same policy on independent instances. Ending a chat leaves the shopper’s budget intact. Concurrent admissions, quota edits, resumes and threshold messages pass integration tests. |
| 2. Establish ownership of work | Backend and data teams | Two processes sharing SQL can serve the same conversation. Starting or replacing a process preserves a peer’s healthy work. Expired work settles without a duplicate native mutation or a second uncertain paid request. Verify text, browser tools, voice and images independently. |
| 3. Rehearse storage and release recovery | DevOps and data teams | Deploy a tested, identifiable backend image and matching extension assets to SIT. Verify the previous client with the new server. Exercise a binary rollback against the upgraded schema and a separate SQL/Blob restore to an isolated target. |
| 4. Qualify behaviour and peak traffic | Storefront, quality and operations teams | A second engineer can run the sanitized journeys, diagnose a failed receipt and reproduce the result against the same theme and revision. Establish latency, refusal and spend targets and run sustained mixed traffic on the intended hosting tier. |
| 5. Approve a controlled rollout | Service owner and DevOps | Record the release pair, migration and rollback revisions, advisory dispositions, quota settings, provider quotas and on-call owner. Widen access only after a separate decision about production storefronts. |

## Shopper session and budget contract

A Roman session begins with shopper engagement and covers all chats in the same shop and browser profile. End Chat, reload and another tab retain that session. After 30 minutes of inactivity the next engagement starts a new one. An open panel polling for state does not represent fresh engagement. A browser can discard its site data, so anonymous sessions do not identify a person across devices.

| Setting | Default | What it controls |
| --- | ---: | --- |
| New sessions per rolling hour | 200 | All authorized shops and backend instances combined. When multiple stores are installed, admission leaves up to 10% for each other installed shop until it uses its share. A single installed shop can use the entire allowance. Continuing an active session uses its existing place. |
| Daily soft spend limit | $1,000 | At the limit new sessions see “Roman is busy. Please try again later.” Active sessions can continue within their other limits. |
| Daily hard spend limit | $1,100 | Stops new paid turns across the service. Shoppers can still read existing content and stop an active session. |
| Spend per shopper session | $10 | New paid work in that session returns “Please come back later to continue using Roman.” A new chat in the same session uses the same budget. |

Spend is an estimated USD backstop, not an invoice. The priced ledger covers the trailing day and the initiating shopper visit. It does not reprice historical usage on the request path. Provider receipts remain the source for usage reporting. Settings apply service-wide. Any authenticated admin of either authorized shop may manage them in **Quota**.

An advisor reply checks its initiating visit when claiming the turn. Each replica refreshes the same SQL spend snapshot every 1.5 seconds and stops dispatching text calls if its sample is 5 seconds old. It limits projected outstanding spend to $100 per replica. This uses estimated tokens for known text and the conservative ceiling for opaque inputs. A reply saves one priced charge with its batch of physical usage receipts, without an up-front SQL hold. Unconfirmed charges use the conservative ceiling. Simultaneous dispatches on different replicas can exceed the configured spend threshold before the next sample. A process loss can leave spend for its in-progress replies unrecorded. The global hourly new-session gate remains transactional.

Live voice, room analysis, image generation and availability probes still reserve before paid work. Image and analysis workers reserve before taking the Gallery or installation locks and recheck ownership and eligibility before dispatch. A priced outcome replaces the reserve, and a verified non-charge releases it. An ambiguous dispatch is not a confirmed non-charge, even if the shopper saw an error. Do not retry it to recover a missing reply. Record provider evidence before correcting an ambiguous ledger entry. These estimates do not replace any provider-side spending controls.

For reconciliation, use the assistant message ID for a text charge and the attempt, voice session or probe ID for other work. A text charge can include conservative estimates for ambiguous calls. Check the linked physical usage rows before treating the total as measured spend.

## Trace a shopper issue

1. Find the shop, release pair, conversation and affected turn in the merchant dashboard or sanitized telemetry. Check whether Roman admitted a fresh session, resumed one or refused the request. Check the reason before classifying a busy response as a model failure.
2. Trace the turn from the authenticated customer route to its SQL claim, provider usage and terminal publication. For a storefront action, look for the browser claim, native result and durable receipt before advising a customer to retry. For an interrupted billable request, distinguish a known failure before dispatch from an unknown provider outcome.
3. For a private image, check the upload owner, retained source, preview state and Blob key. A completed comparison can still require its original after a shopper deletes the upload. Do not place photos, private notes, credentials or raw customer dialogue in incident tickets.
4. For a partial outage, check app readiness, worker lease age, SQL and Blob health and provider availability. Use a synthetic storefront session for diagnosis. Give on-call staff the environment, issue time, request identifier, error category and whether any irreversible action already completed.

An individual upload deletion preserves the original needed by its surviving previews. A verified Gallery media erasure removes the original uploads and generated previews across that Gallery while retaining metadata and cost records. Follow the [customer-data runbook](../admin/runbooks/customer-data.md) for the operator steps and verification.

## Release and recovery decisions

Build and record the source revision, OCI digest, extension asset hashes, schema version and environment-specific Shopify release ID. Apply additive schema changes with a release identity before application rollout. Verify that overlapping worker revisions coordinate safely in SIT. Protect migration, deployment and Shopify release credentials separately.

The spend-ledger cutover is an exception to overlapping releases. Drain the old backend before applying the ledger migration. The new backend imports recent historical spend once before it listens. Keep the database across subsequent releases. After the new backend accepts replies, don't run the old per-attempt quota binary against the same database because it would count reply allowances and their physical receipts twice. Use a ledger-compatible rollback image. Treat restoration of a pre-cutover backup as a data-loss recovery, not a normal rollback.

Release a backward-compatible backend before releasing the extension. Test stale open browser tabs and an earlier extension against it. Roll back by routing traffic to a known compatible image and releasing the corresponding Shopify version. Restoring an older database belongs to a data-loss incident and needs a separate business decision.

Set recovery time, recovery point and data-retention targets with the service owner. Test a paired SQL/Blob restore in an isolated environment with a private container. Verify retained asset keys, lengths and available hashes, then check merchant authentication, private image access and a Before/After comparison. Keep cloud private networking, secrets, registry permissions, backup policy, alert routes and environment approvals under the DevOps team's infrastructure-as-code ownership.

## Release qualification at peak traffic

At 40,000 storefront sessions per hour, a 0.5% new Roman session rate averages 200 starts/hour. A 1% rate averages 400. A global allowance of 200 intentionally rejects excess new sessions even with spare compute capacity. Observe open, start, resume and refusal counts separately. An admitted-session chart alone cannot explain how many shoppers were turned away.

Qualify a sustained hour plus short bursts. Mix cold storefront visits, open idle panels, active and restored text sessions, merchant reporting, uploads, previews and 50 simultaneous voice sessions. Use disposable SQL/Blob resources and a stub provider for repeatable infrastructure tests. Use a bounded live canary for real theme, provider latency and quota checks. Record browser first-word and usable reply percentiles, active work, SQL admission/connection waits, Node and SQL CPU/RAM, Blob failures and estimated spend by release. A single 500-turn burst with pre-created chats cannot measure one hour of new-session admissions or establish voice provider capacity.

## Local qualification evidence

Two backend processes shared one disposable SQL Server database. Across both authorized development shops, 201 new shoppers produced 200 admissions and one quota refusal. All 200 resumed through the other process. With starts spread over 30 seconds, admission p95 was 39 ms. With all 201 submitted together, the two local runs completed in 3.29 and 6.23 seconds, with admission p95 of 3.14 and 5.90 seconds respectively. These figures measure local admission without an external model call.

An independent two-process test exercised reply drafts, retraction, terminal events, browser tool receipts and cancellation. A separate mixed smoke test completed 12 stubbed turns while the other process served Gallery, availability and restore reads. Neither exercise establishes a production engagement rate or a hosted latency target. See the [benchmark commands](../admin/README.md#database-burst-benchmark) and [SIT journey guide](testing/README.md).

For a hosted release, the [promotion workflow](../.github/workflows/promote.yml) ties a successful CI run to an image digest, Shopify target, approved configuration digest, version and change evidence. Archive the exact reviewed named TOML, manifests, scan and SBOM in corporate artifact storage. The handover image scan identified one medium advisory, CVE-2025-60876, against three BusyBox packages. The scanner listed no fixed Alpine package for these matches. Platform security owns its review and re-scan on each candidate. DevOps owns the environment approvals and infrastructure. Verify the authenticated storefront, cross-version compatibility, provider capacity and paired restore on the intended Azure tier before production exposure.
