# Roman admin and backend

This React Router app serves the embedded Shopify admin, customer APIs, assistant tools and background processing. Shopify serves the customer extension separately. All commands start at the repository root with Node 22 and the shared npm install. See the [root setup](../README.md) for prerequisites.

## Local Docker backend

Copy `.env.example` to `.env` if needed. Set the Shopify registration's `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` and `SCOPES`. Set `OPENAI_API_KEY` for live assistant calls. Keep `.env` private.

```powershell
./dev/start.ps1
docker compose logs -f admin
```

Open http://127.0.0.1:3000/health/ready. Compose creates a local SQL Server database, applies Prisma migrations and checks the private Azurite container. The script creates an ignored `.env.sql` for the SQL credentials. Keep it with the two named volumes, `roman-ai-sql-data` and `roman-ai-blob-data`. Use `docker compose down` to stop without removing data. For configuration-only changes use `./dev/start.ps1 -SkipBuild`. If a candidate fails readiness, the script can restore the previous verified image. Use `./dev/start.ps1 -Rollback` to select it deliberately.

The development registration on the original workstation uses port 3100 and https://roman-ai-dev.fastlanekarting.co.uk. A colleague needs an approved public HTTPS origin and a matching Shopify configuration to test installed stores. Verify both local and public `/health/ready` before testing. The [storefront preview](../frontend/README.md#local-preview) works independently of this setup.

The pre-launch cleanup migration removes the retired room-cleanup column. When updating the existing development installation, retain a paired backup before applying it. Any rollback after applying it needs an image that uses the new schema.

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
| [insights/](insights/) and [usage/](usage/) | Merchant read models, usage and costs |
| [../prisma/](../prisma/) | Azure SQL schema and migrations |
| [../shared/](../shared/) | Browser-safe wire contracts shared with the storefront |

Every protected merchant loader and action calls [authenticateMerchantAdmin](auth.server.ts) and scopes data access to its authenticated shop. That helper also enforces Roman's merchant allowlist. Customer routes authenticate their own shop, origin and resource credentials through the appropriate server entry point. Keep provider credentials and data access in server-only modules. The Prisma Session model is Shopify authentication storage. Shopper conversations and quota sessions have their own models.

Keep each workflow in its owning knowledge module. The channel prompts share the advisor policy. The database owns the conversation and browser-action receipts. Resuming a reply can read existing receipts without repeating a confirmed cart mutation or paid request. Use the [advisor evaluations](evals/README.md) for targeted behaviour checks and the [SIT journeys](../docs/testing/README.md) for a live release.

## Conversation inspection and usage

The embedded admin shows shop-scoped transcripts, tool receipts, model attempts and image activity. It pages the detail views while displaying whole-conversation usage. Missing usage or rates appear as incomplete coverage. [Pricing](pricing/rates.server.ts) owns effective dates and model tiers. Either authorized development shop's admins can manage the global Quota. See the [session and spending contract](../docs/engineering-handover.md#shopper-session-and-budget-contract).

For a customer incident, find the release, shop and affected conversation, then trace the saved request and terminal receipt. Check API Errors for provider availability and quota reasons before retrying. Use the [data runbook](runbooks/customer-data.md) for media erasure, access revocation and paired SQL/Blob recovery.

## Database burst benchmark

Build the backend and use the local test connections above. The benchmark uses synthetic shoppers and a stub provider. It reports admission and reply timings and checks durable receipts.

```powershell
npm run build:admin
npm run bench:db -- --concurrency=100,500 --history-turns=132 --sessions-per-hour=500 --sql-connections=16 --app-worker-threads=4 --assert-clean
npm run bench:db -- --instances=2 --mode=bootstrap --concurrency=201 --pace-ms=30000 --expect-session-refusals=1 --assert-clean
```

Run the same scenario on each candidate using an idle SQL instance. Include `--linked-gallery` and the Azurite fixture when measuring private Gallery reads. Qualify the intended hosting tier and paid providers separately. [Capacity rehearsal](../docs/engineering-handover.md#release-qualification-at-peak-traffic)

## Azure deployment

Each environment uses a dedicated Azure SQL database and private Blob container. All replicas in that environment share them. Leave `ROMAN_LOCAL_SQL`, `ROMAN_LOCAL_BLOB` and `ROMAN_BLOB_CONNECTION_STRING` unset in Azure.

1. Provision SQL with `dbo`, `Latin1_General_100_BIN2`, `ALLOW_SNAPSHOT_ISOLATION` and `READ_COMMITTED_SNAPSHOT`. Set `DATABASE_URL` with TLS verification. Provision a private Blob container and configure `ROMAN_BLOB_SERVICE_URL` and `ROMAN_BLOB_CONTAINER`. Grant the serving managed identity Storage Blob Data Contributor on that container. Set `AZURE_CLIENT_ID` only for a user-assigned identity.
2. Run `node dev/docker-start.mjs migrate` once using the approved image and the migration principal's `DATABASE_URL`. Install the [runtime SQL role](../dev/sql-runtime-role.sql) after the first migration and grant it to the separate runtime database user.
3. Deploy that image with the runtime credentials. Configure `/health/live` for liveness and require HTTP 200 from `/health/ready` before traffic. Run signed storefront bootstrap and retrieve an authenticated Gallery image.
4. Release the matching Shopify extension separately. Record the image digest, migration and Shopify version together. Rehearse rollback to the previous compatible release with the current schema and an open storefront tab.

The [promotion workflow](../.github/workflows/promote.yml) prepares artifacts. Follow the [release handover](../docs/engineering-handover.md) to deploy and record the running pair.

## Shopify configuration

Use the base `shopify.app.toml` as a starting point for a named environment configuration. Set the matching client ID, public application origin and `/auth/callback`. Preserve the relative app proxy and webhook paths. The original workstation keeps `shopify.app.local.toml` ignored.

For a hosted release, check out the promotion's `sourceCommit` and extract its `storefront.tar.gz`. Set `SHOPIFY_API_KEY` and `SHOPIFY_APP_URL` for the target. With $promotionFile set to the environment's `promotion.json`, create the inactive version after the backend is ready.

```powershell
$release = Get-Content -Raw -LiteralPath $promotionFile | ConvertFrom-Json
npm run deploy -- --config $release.shopifyConfig --version $release.intendedShopifyVersion --prepared $promotionFile --no-release
```

After environment smoke checks, activate the recorded version.

```powershell
shopify app release --config $release.shopifyConfig --version $release.intendedShopifyVersion
```

Publication affects every store with that registration. Follow the [root publish instructions](../README.md#publish) for the local registration.
