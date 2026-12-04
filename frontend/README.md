# Roman storefront

The customer app is Preact in the theme extension's Shadow DOM. The launcher loads the app and stylesheet on first use. Roman's memory router switches between Chat, Cart and Gallery, while the storefront retains its own URL, native product form, cart and checkout.

## Local preview

Install dependencies once from the [repository root](../README.md). The standalone preview uses a demo storefront with the hd-dev-multi profile. You can work on the interface here without a Shopify account or a running backend. Live configuration, price and cart checks need an installed theme.

```powershell
npm run dev:frontend
```

Open http://127.0.0.1:5173. To work against the real backend, follow the [admin Docker setup](../admin/README.md#local-docker-backend). For an eligible Shopify CLI preview, follow [host database setup](../admin/README.md#native-hot-reload) first. Use `npm run watch:frontend` to rebuild extension assets as you edit.

## Ownership

| Path | What it owns |
| --- | --- |
| [src/bootstrap.ts](src/bootstrap.ts) and [src/runtime.ts](src/runtime.ts) | Launcher, lazy startup and teardown |
| [src/app.tsx](src/app.tsx) and [src/chat/](src/chat/) | App views, timeline, input, buttons and cards |
| [src/session/](src/session/) | Customer credentials, snapshots, streaming, voice and browser tool dispatch |
| [src/navigation/](src/navigation/) | Native theme navigation, page preparation and cart context |
| [src/tools/](src/tools/) | Native product form, measurement, price, samples and cart controls |
| [src/visualizations/](src/visualizations/) | Upload drafts, private Gallery reads, preview cards and image viewer |
| [../shared/](../shared/) | Browser-safe tool and response contracts |

The session client owns publication of conversation state. `response-decoders.ts` validates wire responses. `voice-lifecycle.ts` manages the tab's voice transport and timers. Keep rendering on the public session interface. End Chat closes the conversation. Reload can restore it, and tabs on the same storefront share the shopper identity used for spending and admissions. Voice starts by choice and reopening the app restores text mode.

The open panel checks text-provider health and Gallery availability while the tab is visible. It pauses polling in the background and refreshes when the shopper returns. A text outage pauses queued text input while voice controls and heartbeats continue.

Native controls determine configuration, settled price and cart outcomes. Roman asks for on-screen confirmation before a text or voice action can empty the basket. If the basket changes before submission, the approval expires. Preserve request IDs when checking uncertain writes and rely on the actual native result. A verified product selection can continue across a full page load when leaving the native cart. The restored tab reports the original navigation result after checking the landing product. Browse links and voice retain their own navigation rules.

In text chat, a confirmed sample from another product can return to the pending fitting page before Roman shows the next question. The browser checks that the same sample visit still owns the page and uses the original product URL, including its variant. A return does not reapply native form settings. Release the matching backend and storefront bundle together for this guarded command.

A shopper's first confirmed photo upload creates their private Gallery for this shop, storefront origin and browser. Opening Roman restores a saved Gallery. Uploads require explicit shopper consent and start analysis separately from preview generation. The image viewer shares controls for originals and comparisons. Failed previews stay in the chat where the shopper can retry with the saved source. See the [customer data runbook](../admin/runbooks/customer-data.md) for individual media deletion and support erasure.

Photo uploads use chat proof in the `X-Roman-Upload-Chat` header so the server can authorize the chat before reading the image. Promote the matching backend and Shopify extension together. If a shopper still has an older storefront tab open, refresh the storefront before uploading again. Private Gallery reads use a bounded browser queue and revalidate cached bytes after one minute. Already displayed and downloaded images may remain on the device.

Quiet journey capture keeps home, cart, search, and catalog paths, including localized catalog routes. It derives labels from those paths and ignores theme headings, custom pages, query strings, and fragments.

## Theme integrations

| Shop or theme | Integration |
| --- | --- |
| hd-dev-single.myshopify.com | [Dev single](src/navigation/themes/hd-dev-single/README.md) uses the [Blinds 2go UK](src/navigation/themes/blinds-2go-uk/README.md) adapter. |
| hd-dev-multi.myshopify.com | [Dev multi](src/navigation/themes/hd-dev-multi/README.md) uses the [SelectBlinds](src/navigation/themes/selectblinds/README.md) adapter. |
| Blinds 2go Ireland | [Ireland adapter](src/navigation/themes/blinds-2go-ie/README.md) |

The registry selects by permanent shop identity. Theme support and server authorization are separate. Add theme-specific selectors or lifecycle hooks to the owning adapter. Share navigation, history and supported payment integration logic at the common owner. Keep generated asset paths and hashes out of application code.

Use the installed development registration to check the two dev themes. Set its backend and HTTPS origin, publish the local extension using the [root instructions](../README.md#publish), then enable **Assistant icon** under **App embeds**. Use the theme's normal native controls to verify Roman's observations about measurements, price and cart. Preserve the extension UID and block handle.

When in-place storefront navigation fails, preserve the browser console across navigation and check the Roman diagnostic for the reason. Follow the owning theme README for theme-specific requirements. Test Back/Forward, full reload, rapid navigation, checkout entry and the exact product shown after a cart handoff.

## Assets and styling

Styles live in the Shadow DOM. Use the established theme fonts with the existing fallbacks. Keep brand sources under [src/assets/](src/assets/). The build uses the Blinds2go lockup and keeps the SelectBlinds lockup for future use. The build generates ivory variants and the runtime stylesheet.

The [theme extension](../extensions/vx-roman-ai-assistant) owns Liquid and translations. The initial launcher has a 10 KB budget and resolves its fixed lazy runtime from the same versioned Shopify CDN directory as the running loader. Put customer features in the lazy runtime and verify focus, scroll, viewport and reduced motion within the Shadow DOM. Generated bundles, style sheets and copied assets are excluded from Git.

## Verification

```powershell
npm run check
npm run build:frontend
node --test dev/testing/responsive-gallery.test.mjs
```

Use the [local database and Blob fixture instructions](../admin/README.md#local-integration-checks) for the complete test suite. The responsive Gallery check opens a local page in Chrome. Set `CHROME_BIN` if Chrome is outside PATH. For extension changes also run `shopify app build` for Theme Check.

On the installed theme, check a cold open, close during loading, cached reopen, narrow and wide viewport layouts, keyboard focus, text and cards in a streamed reply, and restored chat after navigation. Validate measuring, native pricing and cart, and private Gallery actions using the [SIT journeys](../docs/testing/README.md). Unit and local browser tests cover the implementation. Store fixtures and live provider performance are checked in SIT.
