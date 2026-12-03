import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";

// A fixture PDP served on loopback. CSP prevents Chrome from requesting the illustrative CDN paths.
const gallery = (name) => `
  <div class="${name}" data-main-product-media-gallery>
    <img width="64" height="64" src="https://cdn.shopify.com/s/files/1/2/files/${name}_Colorized.jpg">
    <div hidden><img src="https://cdn.shopify.com/s/files/1/2/files/hidden_Colorized.jpg"></div>
  </div>`;
const page = `<!doctype html><html><head>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'">
  <style>.desktop {display:none} @media (min-width:768px) { .mobile {display:none} .desktop {display:block} }</style>
  </head><body><main><main-product update-url="true" product-url="/products/shade">
    <script type="application/json" data-selected-variant>{"id":140}</script>
    ${gallery("mobile")}${gallery("desktop")}
  </main-product></main><output></output><script type="module" src="/fixture.js"></script></body></html>`;

test("product preparation uses only the gallery visible at the browser's breakpoint", async (t) => {
  const bundle = await build({
    stdin: {
      contents: `
        import { loadVisualizationProductPreparation } from "./frontend/src/tools/product-references";
        const result = await loadVisualizationProductPreparation(location.href, new AbortController().signal);
        document.querySelector("output").textContent = JSON.stringify(
          result?.references.map(({ url }) => new URL(url).pathname.split("/").pop())
        );
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const server = createServer((req, res) => {
    if (req.url === "/products/shade") {
      res.writeHead(200, { "Content-Type": "text/html" }).end(page);
    } else if (req.url === "/fixture.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle.outputFiles[0].text);
    } else if (req.url === "/products/shade.js") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        id: 1, title: "Fixture blind", variants: [{ id: 140, title: "Grey" }, { id: 141, title: "Blue" }],
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const profile = await mkdtemp(join(tmpdir(), "roman-gallery-browser-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }));
  const executable = process.env.CHROME_BIN || "google-chrome";
  for (const [width, visible] of [[640, "mobile"], [1280, "desktop"]]) {
    const { stdout } = await promisify(execFile)(executable, [
      "--headless", "--disable-background-networking", "--no-first-run", "--dump-dom",
      `--window-size=${width},900`, `--user-data-dir=${profile}`, "--virtual-time-budget=10000",
      `http://127.0.0.1:${server.address().port}/products/shade`,
    ], { timeout: 30000, windowsHide: true });
    assert.equal(/<output>(.*?)<\/output>/.exec(stdout)?.[1], JSON.stringify([`${visible}_Colorized.jpg`]),
      `Expected only the visible gallery at ${width}px`);
  }
});
