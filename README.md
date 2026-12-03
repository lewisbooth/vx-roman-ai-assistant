# Roman AI Assistant

A customer assistant foundation for SelectBlinds and Blinds 2go stores. A compact Ask Roman launcher beside the header search bar opens a fullscreen shopping experience, loads the Preact app on demand and preserves its instance across successful in-place storefront navigation. Normal page loads restore its open/closed state for the current tab. Customer conversations combine GPT-6.1 Terra Fast text chat with transparent GPT-6 Luna Standard availability failover, GPT-Live voice captions, selected product cards, source-grounded measuring with flexible text inputs, fitting guidance and a browsing timeline. Both modes can search, navigate, save product measurements and add the chosen product after one priced customer decision and fresh native configuration validation, without repeated options reviews or an approval panel. Explicit product changes, item removals, quantity changes and whole-cart clearing execute without another approval. Established no-drill intent also authorizes its supported fitting option; Roman selects it when available and states the actual surcharge and configured price. Other optional paid extras and the measurement guarantee retain their consent rules. Confirmed product and sample additions show a non-blocking notification beneath Cart for five seconds. Roman confirms the outcome and continues with the relevant quick answers in the same reply; no extra customer message is sent. Additions remain in the transcript with submitted dimensions when available. Background navigation and manual page visits stay quiet context. The [embedded admin](admin/README.md#conversation-inspection-and-usage) shows this store's sessions, transcripts, recorded usage and estimated costs from dated model rates. The private Gallery saves named room photos, mood boards and reference images in Your Uploads, and Sunburst room previews in Your Visualizations, with one eligible Sunburst 2.5 retry. Photos and previews survive End Chat on the same browser until deleted.

Home tiles start a conversation about measuring, style, no-drill products or room visualization. Roman can select supported PDP options, enter clear customer-provided dimensions in mm/cm/in, offer the available measurement guarantee with its native terms and price, and use the theme's separate free-sample control. A product addition submits the requested number of identical configured blinds in one native action, including theme-managed linked extras. Product and sample additions remain distinct; unsupported customization controls stay with the theme.

If an add request arrives before the customer has seen the configured quote, Roman gives one priced review with the requested count and applicable separate fees. Accepting it authorizes the addition without a second options review. Existing readings and harmless defaults are retained; only a material change or unresolved paid choice needs another decision.

Long conversations retain original history and private working notes with a bounded recent context. Roman checkpoints her notes as she replies, can recall older evidence, pause one window or product layer, work on another and return to unfinished goals. Customer history loads automatically on upward scroll; the [backend README](admin/README.md#long-conversations-and-private-memory) documents memory, recovery and operation limits.

The Preact storefront and React admin use React Router and Tailwind CSS 4, sharing one npm installation and lockfile:

| Location                                                              | Owns                                                         | Runs on                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------- |
| [frontend/](frontend/README.md)                                       | Customer experience and theme navigation                        | Storefront browser; assets on Shopify CDN |
| [admin/](admin/README.md)                                             | Embedded admin console, authentication, webhooks and backend | Local Docker or Azure with SQL and Blob Storage |
| [extensions/vx-roman-ai-assistant/](extensions/vx-roman-ai-assistant) | Liquid app embed and asset loader                            | Shopify                                   |

Root `shared/` contains browser-safe code used by both apps; `prisma/` owns persistence and migrations. Prisma's `Session` stores Shopify authentication; separate conversation and voice models persist customer chat and captions. AI credentials and privileged calls belong on the admin/backend server. OpenAI hosts the models; browser voice audio travels directly over WebRTC. Roman stores captions, not audio. Opening Roman uses text mode; microphone permission and voice startup begin only when the customer selects Start voice. In-place navigation and internal Chat/Cart/Gallery views retain an active connection. Closing the overlay stops voice and preserves the conversation; the header Ask Roman button reopens it in text mode.

## Setup and development

Use Node.js 22 and npm from the repository root. Install Shopify CLI and Docker Desktop with Linux containers. In PowerShell, use `npm.cmd` if execution policy blocks the npm shim.

On first setup:

```powershell
npm ci
Copy-Item .env.example .env
```

Set `SHOPIFY_API_SECRET`, `OPENAI_API_KEY` and `SCOPES=write_app_proxy` in the root `.env` for chat development. Keep an existing `.env` when reinstalling. The customer preview needs neither Shopify credentials nor a database.

Build and start the backend, then start the customer preview:

```powershell
./dev/start.ps1
npm run dev:frontend
```

The customer preview is at http://127.0.0.1:5173 and Compose defaults to host port 3000. The installed development stores use host port 3100 and the public HTTPS origin documented in the [local Docker workflow](admin/README.md#local-docker-backend). Roman's Compose project runs its own SQL Server and Azurite. SQL stores image metadata and Azurite stores private JPEGs. Preserve `roman-ai-sql-data` and `roman-ai-blob-data` together, as well as the read-only `roman-ai-data` volume if it contains a legacy migration source. For existing installs, follow the [one-time image migration](dev/blob-migration.md) before starting this release. Use `docker compose logs -f admin` for logs and `docker compose down` to stop without removing volumes.

For stores eligible for Shopify CLI previews, `npm run dev` manages the tunnel and builds the extension once; run `npm run watch:frontend` alongside it for subsequent changes. For the existing `hd-dev-multi` and `hd-dev-single` installations, use the local preview and publish an app version to test on the stores. Each store has its own [navigation profile](frontend/README.md#theme-integrations).

## Check and build

Set the [local SQL and Azurite test connections](admin/README.md#local-integration-checks) before running checks.

```powershell
npm run check
npm run build
```

`check` runs lint, TypeScript and frontend/backend tests. `build` builds both apps. GitHub Actions runs these commands after `npm ci` on pushes and pull requests; it does not publish. Use `npm test`, `build:frontend` or `build:admin` for focused iteration.

Integration tests use uniquely named SQL fixture databases and isolated private Blob containers. CI starts a disposable SQL Server and Azurite under synthetic credentials. It does not use a local `.env`, the dev gallery or production credentials.

Use the [database burst benchmark](admin/README.md#database-burst-benchmark) to compare concurrent chat admissions and replies on a disposable database without calling live services.

Validate Shopify changes without publishing:

```powershell
shopify app config validate --json
npm run build:frontend
shopify app build
```

Shopify's build includes Theme Check. Generated `build/`, `.react-router/`, extension bundles and copied design assets are excluded from Git; rebuild them instead of editing them. `build:frontend` produces the small launcher, the lazy Preact bundle and its external Shadow DOM stylesheet.

## Publish

```powershell
npm run deploy
```

This runs checks, rebuilds the frontend and releases Shopify configuration and extension assets. Use `npm run deploy -- --version vx-roman-ai-assistant-your-release` with a unique label for predictable release names. The Shopify display name remains **Roman AI Assistant**.

Keep `web_directories = ["."]` in app configs so Shopify CLI uses the root `shopify.web.toml` and skips web configs in archived test folders.

After adding the app-proxy scope, open Roman in each development store's Shopify admin and approve the updated permissions. Enable **Assistant icon** under **App embeds** in the target theme, save and refresh the storefront. An app release reaches every store where this app is installed; a theme preview does not isolate it. Use a separate development app registration before experimenting with an app installed on production stores. Preserve the extension UID and `roman-assistant` block handle.

**Run the admin/backend separately.** The named Cloudflare Tunnel exposes local Docker at `https://roman-ai-dev.fastlanekarting.co.uk`. Keep Docker and the Windows `cloudflared` service running for the installed stores. Publish their configuration explicitly with `npm run deploy -- --config local`. See the [backend setup](admin/README.md#local-docker-backend) and [Shopify configuration](admin/README.md#build-and-shopify-configuration) for the environment and callback URLs. Retain the SQL and Blob data across deployments.

### Roll back the fullscreen experiment

The refinement starting point is also preserved: source tag `roman-before-fullscreen-refinement-20260918` (`937c303`), Docker image `roman-ai-admin:before-fullscreen-refinement-20260918`, and Shopify version `vx-roman-ai-assistant-20260917-fullscreen`. Use these names in the commands below to restore the first fullscreen demo instead of the older sidebar.

The source tag `roman-before-fullscreen-20260917` preserves the previous assistant at `4029e35`. The previous Docker image is retained locally as `roman-ai-admin:before-fullscreen-20260917`.

These historical backend images use SQLite. To recreate the demo after the SQL Server cutover, use the archived source and an isolated copy of the pre-cutover SQLite volume. Do not run the archived images with the current Compose configuration or treat this as a data rollback. Release the matching extension only to its intended development app. The previous sidebar is Shopify version `vx-roman-ai-assistant-20260917-support-approval`.

An extension release restores the previous extension on every store where that app is installed. Do not restore an older database over newer customer conversations.

## Conventions and references

Read [AGENTS.md](AGENTS.md) before changing code. Keep React Router packages aligned and API versions consistent. The lockfile's `qs` and Prisma `deepmerge-ts` overrides address security fixes; remove them only when supported upstream dependencies include those fixes.

See [Shopify React Router](https://shopify.dev/docs/api/shopify-app-react-router), [theme app extensions](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration), [Shopify deployment](https://shopify.dev/docs/api/shopify-cli/app/app-deploy) and [Tailwind with Vite](https://tailwindcss.com/docs/installation/using-vite).
