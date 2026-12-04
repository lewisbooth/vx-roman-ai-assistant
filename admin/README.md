# Roman admin and backend

This React Router app serves the embedded Shopify admin, customer APIs, assistant tools and background processing. Shopify serves the customer extension separately. All commands use the Node 24 installation described in the [root setup](../README.md).

## Local Docker backend

Copy `.env.example` to `.env` if needed. Set the Shopify registration's `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` and `SCOPES`. Set `OPENAI_API_KEY` for live assistant calls. Keep `.env` private.

```powershell
./dev/start.ps1
docker compose logs -f admin
```

Open http://127.0.0.1:3000/health/ready. Compose creates a local SQL Server database, applies Prisma migrations and checks the private Azurite container. The script creates an ignored `.env.sql` for the SQL credentials. Keep it with the two named volumes, `roman-ai-sql-data` and `roman-ai-blob-data`. Use `docker compose down` to stop without removing data. For configuration-only changes use `./dev/start.ps1 -SkipBuild`. If a candidate fails readiness, the script can restore the previous verified image. Use `./dev/start.ps1 -Rollback` to select it deliberately.

The pre-launch cleanup migration removes the retired room-cleanup column. When updating the existing development installation, retain a paired backup before applying it. Any rollback after applying it needs an image that uses the new schema.

### Tunnel for installed development stores

Use an approved tunnel with a public HTTPS hostname that stays stable while testing. Forward it to the Roman backend's loopback host port, set by `ROMAN_ADMIN_PORT` and defaulting to 3000. The [standalone storefront preview](../frontend/README.md#local-preview) does not need a tunnel.

Set `SHOPIFY_APP_URL` in `.env` to the tunnel's HTTPS origin. In the ignored `shopify.app.local.toml`, use the matching development registration, set `application_url` to that origin, and use the same origin plus `/auth/callback` for the OAuth callback. Preserve the relative app proxy and webhook paths and follow the [Shopify configuration guidance](#shopify-configuration). Verify `/health/ready` both on the loopback port and on the public hostname before publishing or testing. Coordinate URL changes if you share a registration, since publishing updates the app for all stores using it.

### Shopify installation lifecycle

The uninstall and scope-change endpoints verify Shopify deliveries without loading or refreshing the merchant's access token. SQL retains the latest uninstall and scope event per permanent shop. A fresh admin token exchange records an authorization boundary so a delayed notification from an earlier installation cannot remove the current session. Scope changes from before that boundary are superseded by the token grant. Opening Roman in Shopify admin after reinstall restores storefront access once the new installation has authorized the app.

Queued room analyses and previews check this state and visualization enablement before sending an image to the provider. A reinstall does not restart work accepted before uninstall. Keep deployment clocks synchronized and monitor Shopify webhook delivery failures. If Shopify confirms an uninstall whose webhook failed, address the delivery and clear the stale installation session before restoring storefront traffic.

### Local integration checks

Use a loopback SQL Server `master` connection that can create test databases and a loopback Azurite endpoint. The tests create disposable databases and private containers. Keep hosted credentials out of these variables.

```powershell
. ./dev/sql-env.ps1
Initialize-RomanSqlEnvironment
docker compose up -d --wait sql azurite
$env:ROMAN_TEST_DATABASE_URL = Get-RomanLocalSqlConnectionString
$env:ROMAN_TEST_BLOB_CONNECTION_STRING = 'DefaultEndpointsProtocol=http;AccountName=roman;AccountKey=cm9tYW4tbG9jYWwtZW11bGF0b3Itb25seS1ub3QtYS1jbG91ZC1zZWNyZXQ=;BlobEndpoint=http://127.0.0.1:11010/roman;'
npm run check
```

The example Blob key is public and works only with the local emulator. If overriding `ROMAN_BLOB_PORT`, update the endpoint port too. Set `ROMAN_SQL_PORT` in the shell before starting Compose if the default host port 11433 is unavailable. Use `npm.cmd` in PowerShell if the npm shim is blocked.

## Native hot reload

Initialize the app database and media container through Compose once. Stop only the admin service and keep sql and azurite running. Use the Roman application database for hot reload and `master` for tests. For Gallery work also set `ROMAN_BLOB_CONNECTION_STRING` to the loopback emulator connection above and leave `ROMAN_BLOB_SERVICE_URL` empty.

```powershell
. ./dev/sql-env.ps1
$env:DATABASE_URL = Get-RomanLocalSqlConnectionString Roman
npm run dev:admin
```

For an eligible Shopify CLI preview, set the same host database connection before running `npm run dev` in place of `npm run dev:admin`. The CLI starts the backend on the host and runs Prisma migrations. Use the [storefront workflow](../frontend/README.md#theme-integrations) for the installed dev shops.

Admin Vite and React Router settings live here. Run npm commands from the repository root. The admin build writes to the root `build/` and route type generation writes to `admin/.react-router/`.

## Backend ownership

| Path | What it owns |
| --- | --- |
| [routes/](routes/) | Shopify admin, webhooks and customer HTTP endpoints |
| [conversations/](conversations/) | Chat lifecycle, advisor turns, tools and durable receipts |
| [conversations/transcript.server.ts](conversations/transcript.server.ts) | Stored response decoding, transcript projections and paged history |
| [prompts/](prompts/) | Shared advisor policy and channel formatting |
| [quota/](quota/) | Shopper sessions, global admission and spend limits |
| [voice/](voice/) | Live connection ownership, transcripts and delegated controls |
| [visualizations/](visualizations/) | Private uploads, analysis, image jobs and Gallery |
| [retention/](retention/) | [Configurable content retention](runbooks/customer-data.md#verify-the-retention-sweep) with metadata and accounting preserved |
| [insights/](insights/) and [usage/](usage/) | Merchant read models, usage and costs |
| [../prisma/](../prisma/) | Azure SQL schema and migrations |
| [../shared/](../shared/) | Browser-safe wire contracts shared with the storefront |

Every protected merchant loader and action calls [authenticateMerchantAdmin](auth.server.ts) and scopes data access to its authenticated shop. That helper also enforces Roman's merchant allowlist. Customer routes authenticate their own shop, origin and resource credentials through the appropriate server entry point. Keep provider credentials and data access in server-only modules. The Prisma Session model is Shopify authentication storage. Shopper conversations and quota sessions have their own models.

Keep each workflow in its owning knowledge module. The channel prompts share the advisor policy. The database owns the conversation and browser-action receipts. Resuming a reply can read existing receipts without repeating a confirmed cart mutation or paid request. Use the [advisor evaluations](evals/README.md) for targeted behaviour checks and the [SIT journeys](../docs/testing/README.md) for a live release.

Voice admission allows 50 simultaneous calls across replicas and one per shopper profile. When several storefronts are installed, admission holds up to five available slots per other shop until that shop uses its share. A single installed shop can use all 50. A camera or photo interaction can add 30 seconds to each quiet period once. The text advisor and live voice have independent failure handling. A temporary text-provider throttle can use the fallback for that reply while healthy voice stays connected.

Gallery photo intake allows ten simultaneous uploads per backend instance across all shops, and one per Gallery. Image decoding and preview generation have separate limits.

Roman verifies product guides and preview references against the authenticated shop's published catalogue. If storefront HTML or product JSON returns HTTP 403, Shopify's Storefront API can supply the published guide library or verify product images. A preview can omit theme-only images in that case if a selected installation image is independently verified. Product-specific guide links still require the exact published PDP. A password-protected or session-only catalogue needs an approved public or server-owned source for content unavailable through the API.

## Conversation inspection and usage

The embedded admin shows shop-scoped transcripts, tool receipts, model attempts and image activity. It pages the detail views while displaying whole-conversation usage. Missing usage or rates appear as incomplete coverage. [Pricing](pricing/rates.server.ts) owns effective dates and model tiers. Either authorized development shop's admins can manage the global Quota. See the [session and spending contract](../docs/engineering-handover.md#shopper-session-and-budget-contract).

For a customer incident, find the release, shop and affected conversation, then trace the saved request and terminal receipt. Check API Errors for provider availability and quota reasons before retrying. Use the [data runbook](runbooks/customer-data.md) for media erasure, access revocation and paired SQL/Blob recovery.

For Gallery incidents, match upload and preview admission failures by the opaque request ID and worker failures by job ID. Failure logs show the current stage and its elapsed time. SQL lock failures include the lock class and result, without a shop or resource key. A committed preview attempt and entry into the provider call are logged separately, so a dispatch failure does not look like a failed image generation. Check the durable attempt receipt before retrying.

## Database burst benchmark

Build the backend and use the local test connections above. The benchmark uses synthetic shoppers and a stub provider. It reports admission and reply timings and checks durable receipts.

```powershell
npm run build:admin
npm run bench:db -- --concurrency=100,500 --history-turns=132 --sessions-per-hour=500 --sql-connections=16 --app-worker-threads=4 --assert-clean
npm run bench:db -- --instances=2 --mode=bootstrap --concurrency=201 --pace-ms=30000 --expect-session-refusals=1 --assert-clean
```

Run the same scenario on each candidate using an idle SQL instance. Include `--linked-gallery` and the Azurite fixture when measuring private Gallery reads. Qualify the intended hosting tier and paid providers separately. [Capacity rehearsal](../docs/engineering-handover.md#release-qualification-at-peak-traffic)

To exercise recorded-spend admission, replay tool follow-up rounds with recent usage and concurrent Gallery and restore reads. Use compact transport to exercise the storefront's versioned terminal update across replicas. Run the same command with `--recent-usage=0` to catch contention on the first receipt writes to an empty table. Compare completed replies, receipt settlement timings and final transport counts. Ordinary text should have one charged ledger entry per reply and no dispatch-time quota transaction. The stub makes no live model or image requests.

```powershell
npm run bench:db -- --instances=2 --text-transport=compact --linked-gallery --background-reads --concurrency=100,500 --history-turns=8 --tool-rounds=2 --recent-usage=8000 --sessions-per-hour=500 --provider-ms=50 --sql-connections=16 --app-worker-threads=4 --assert-clean
```

## Azure deployment

Each environment uses a dedicated Azure SQL database and private Blob container. All replicas in that environment share them. Leave `ROMAN_LOCAL_SQL`, `ROMAN_LOCAL_BLOB` and `ROMAN_BLOB_CONNECTION_STRING` unset in Azure.

1. Provision SQL with `dbo`, `Latin1_General_100_BIN2`, `ALLOW_SNAPSHOT_ISOLATION` and `READ_COMMITTED_SNAPSHOT`. Set `DATABASE_URL` with TLS verification. Provision a private Blob container and configure `ROMAN_BLOB_SERVICE_URL` and `ROMAN_BLOB_CONTAINER`. Grant the serving managed identity Storage Blob Data Contributor on that container. Set `AZURE_CLIENT_ID` only for a user-assigned identity.
2. Run `node dev/docker-start.mjs migrate` once using the approved image and the migration principal's `DATABASE_URL`. Install the [runtime SQL role](../dev/sql-runtime-role.sql) after the first migration and grant it to the separate runtime database user.
3. Deploy that image with the runtime credentials. Configure `/health/live` for liveness and require HTTP 200 from `/health/ready` before traffic. Run signed storefront bootstrap and retrieve an authenticated Gallery image. Exercise upload with the matching extension. A storefront tab still running the old upload client receives a refresh instruction because the new backend verifies the conversation before reading the photo. Release the matching extension promptly and check the old-tab refresh path in SIT.
4. Release the matching Shopify extension separately. Record the image digest, migration and Shopify version together. Rehearse rollback to the previous compatible release with the current schema and an open storefront tab.

The [promotion workflow](../.github/workflows/promote.yml) prepares artifacts. Follow the [release handover](../docs/engineering-handover.md) to deploy and record the running pair.

## Shopify configuration

Use the base `shopify.app.toml` as a starting point for a named environment configuration. Set the matching client ID, public application origin and `/auth/callback`. Preserve the relative app proxy and webhook paths. Keep workstation-specific values in the ignored `shopify.app.local.toml` and `.env`.

Declare the public Roman backend origin under `[network_access].allowed_sources` in the named file. Shopify requires the declaration for theme app extensions and app proxies from 8 December 2026. Check the storefront's external requests during release qualification. [Shopify network access configuration](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration#network_access)

For each hosted environment, review the complete named TOML, including access scopes, webhook subscriptions and app proxy target. Set the lowercase SHA-256 of the approved file in that protected GitHub Environment's `ROMAN_SHOPIFY_CONFIG_SHA256` variable before promotion. On PowerShell, `(Get-FileHash -Algorithm SHA256 -LiteralPath shopify.app.production.toml).Hash.ToLowerInvariant()` prints the digest for the production file. Keep the reviewed file with its change record and preserve its exact bytes, including line endings. The promotion receipt records the approved digest. After a reviewed configuration change, rerun promotion for the new digest.

For a hosted release, check out the promotion's `sourceCommit`, extract its `storefront.tar.gz` and place the approved named TOML at the project root. Set `SHOPIFY_API_KEY` and `SHOPIFY_APP_URL` for the target. The publisher checks the registration, exact configuration bytes and storefront against the promotion receipt. With $promotionFile set to the environment's `promotion.json`, create the inactive version after the backend is ready.

```powershell
$release = Get-Content -Raw -LiteralPath $promotionFile | ConvertFrom-Json
npm run deploy -- --config $release.shopifyConfig --version $release.intendedShopifyVersion --prepared $promotionFile --no-release
```

After environment smoke checks, activate the recorded version through the same receipt checks.

```powershell
npm run deploy -- --config $release.shopifyConfig --version $release.intendedShopifyVersion --prepared $promotionFile --activate
```

Publication affects every store with that registration. The unpromoted `local` path accepts the development registration in the tracked base configuration. Follow the [root publish instructions](../README.md#publish) for that registration.
