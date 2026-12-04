# Roman AI Assistant

Roman helps shoppers choose, measure and configure blinds on supported Shopify storefronts. It can quote a configured product, act on a confirmed cart choice, guide measuring from a verified source and show a private preview in the shopper's room. The native theme controls and receipts determine what actually happened.

| Work on | Start here |
| --- | --- |
| Shopper interface, accessibility and native theme adapters | [Frontend](frontend/README.md) |
| Shopify embed and lazy launcher | [Extension](extensions/vx-roman-ai-assistant) |
| Chat, voice, provider settings, tools and media | [Backend ownership](admin/README.md#backend-ownership) |
| Merchant reporting and global budgets | [Admin](admin/README.md#conversation-inspection-and-usage) and [quota policy](docs/engineering-handover.md#shopper-session-and-budget-contract) |
| SQL and private Blob Storage | [Migrations](prisma) and [Azure deployment](admin/README.md#azure-deployment) |
| Release, diagnosis, rollback and load qualification | [Engineering handover](docs/engineering-handover.md) |

The customer app runs Preact in a Shadow DOM. Shopify serves its extension assets. The separately hosted backend runs the React merchant dashboard and the authenticated customer API. Both apps share one lockfile and browser-safe contracts in `shared/`.

## Setup and development

Use Node.js 24 LTS and its bundled npm 11 from the repository root. Install Shopify CLI and Docker Desktop with Linux containers. In PowerShell, use `npm.cmd` if execution policy blocks the npm shim.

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

The customer preview is at http://127.0.0.1:5173 and Compose defaults to host port 3000. To test an installed development store, [connect your local backend through a public HTTPS tunnel](admin/README.md#tunnel-for-installed-development-stores). Roman's Compose project runs SQL Server and Azurite for local development. SQL stores records and image metadata. Blob Storage holds private JPEGs. Preserve `roman-ai-sql-data` and `roman-ai-blob-data` together. Use `docker compose logs -f admin` for logs and `docker compose down` to stop without removing volumes.

For stores eligible for Shopify CLI previews, follow the [host database setup](admin/README.md#native-hot-reload) before running `npm run dev`. The CLI manages the tunnel and builds the extension once. Run `npm run watch:frontend` alongside it for later changes. For the existing `hd-dev-multi` and `hd-dev-single` installations, use the local preview and publish an app version when you need to test on those stores. Each store has its own [navigation profile](frontend/README.md#theme-integrations).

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

Shopify's build includes Theme Check. Generated `build/`, `admin/.react-router/`, extension bundles and copied design assets are excluded from Git; rebuild them instead of editing them. `build:frontend` produces the small launcher, the lazy Preact bundle and its external Shadow DOM stylesheet.

## Publish

For the installed development registration, run this from the release checkout with its development environment configured. Replace the example version with the revision being released.

```powershell
npm run deploy -- --config local --version vx-roman-ai-assistant-your-release
```

The publisher checks the selected registration and callback origin before releasing the Shopify configuration and rebuilt extension. A release reaches every store with that app installed. Keep `web_directories = ["."]`, the extension UID and the `roman-assistant` block handle stable. Open the app in each authorized shop's admin to approve any changed scope, then enable **Assistant icon** under **App embeds** in its theme.

Deploy the backend and matching schema before publishing the storefront assets. For the local registration, set up and verify [your development tunnel](admin/README.md#tunnel-for-installed-development-stores) before publishing. Hosted environments use separate registrations, secrets and data. For promotion, retain the image digest, migration revision, extension hashes and Shopify version together. See the [Azure deployment guide](admin/README.md#azure-deployment), [phased handover](docs/engineering-handover.md) and [shopper journey checks](docs/testing/README.md).

## Conventions and references

Read [AGENTS.md](AGENTS.md) before changing code. Keep React Router packages aligned and API versions consistent. The root manifest carries security overrides for runtime and build dependencies. Remove an override once supported upstream versions resolve to patched packages. CI checks the full npm lockfile for high-severity advisories and scans the built serving image separately.

See [Shopify React Router](https://shopify.dev/docs/api/shopify-app-react-router), [theme app extensions](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration), [Shopify deployment](https://shopify.dev/docs/api/shopify-cli/app/app-deploy) and [Tailwind with Vite](https://tailwindcss.com/docs/installation/using-vite).
