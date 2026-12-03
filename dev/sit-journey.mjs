import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import process from "node:process";
import { openChromeSession } from "./testing/webdriver.mjs";

// Only these isolated development storefronts may receive the test turn.
const stores = new Map([
  ["hd-dev-single.myshopify.com", "https://shopify-single-dev.hdecom.com"],
  ["hd-dev-multi.myshopify.com", "https://hd-dev-multi.myshopify.com"],
]);
const question = "What is the difference between a light-filtering blind and a blackout blind?";
const usage = "Run node dev/sit-journey.mjs --live to submit one billable text turn on an isolated development store. Set ROMAN_SIT_SHOP, ROMAN_SIT_THEME, ROMAN_SIT_APP_SHA and ROMAN_SIT_MODEL first. See docs/testing/README.md.";

async function until(label, read, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(200);
  } while (performance.now() < deadline);
  throw new Error("Missing browser evidence: " + label);
}

async function run() {
  const shop = process.env.ROMAN_SIT_SHOP;
  const origin = stores.get(shop);
  const theme = process.env.ROMAN_SIT_THEME;
  const appSha = process.env.ROMAN_SIT_APP_SHA;
  const model = process.env.ROMAN_SIT_MODEL;
  if (!origin || !theme?.trim() || !model?.trim() || !/^[a-f0-9]{7,40}$/i.test(appSha ?? "")) {
    throw new Error(usage);
  }
  const report = {
    attempt: randomUUID(), goal: "G01-focused", startedAt: new Date().toISOString(),
    shop, origin, declaredRelease: { appSha, theme, model },
    rubricSha256: createHash("sha256").update(
      await readFile(new URL("../docs/testing/README.md", import.meta.url)),
    ).digest("hex"),
    observations: [], replyMs: null, cleanup: "no turn submitted", status: "INCOMPLETE",
  };
  let page;
  let submitted = false;
  try {
    page = await openChromeSession(process.env.ROMAN_SIT_WEBDRIVER);
    report.browser = "Chrome " + page.browserVersion;
    await page.navigate(origin + "/?roman=true");

    // Return only displayed controls. Recheck the shop and origin on each read,
    // including cleanup, in case the theme redirects after navigation.
    const visible = (selector, host = "roman-ai-assistant") => page.evaluate(
      (shop, origin, host, selector) => {
        const embed = document.querySelector("roman-ai-assistant");
        if (location.origin !== origin || embed?.dataset.shop !== shop) return null;
        return [...(document.querySelector(host)?.shadowRoot?.querySelectorAll(selector) ?? [])]
          .find((element) => element.checkVisibility({ visibilityProperty: true }) && !element.disabled) ?? null;
      }, shop, origin, host, selector,
    );
    const find = (selector, host) => until(selector, () => visible(selector, host));
    const click = async (selector, host) => page.click(await find(selector, host));
    const welcome = ".roman-chat[data-welcome-theme] .roman-welcome-tile";
    const launcher = "[data-roman-header-launcher]";
    const endChat = async () => {
      if (await visible("button[aria-expanded=false]", launcher)) {
        await click("button", launcher);
      }
      await click(".roman-end-chat");
      await click("[data-roman-confirm-end]");
      await find(welcome);
      report.cleanup = "End Chat confirmed";
    };

    try {
      await find(welcome);
      const composer = await find("textarea[data-roman-composer]");
      report.observations.push("Fresh welcome and enabled text composer");
      await page.sendKeys(composer, question);
      const send = await find(".roman-composer button[type=submit]");
      const start = performance.now();
      submitted = true; // A lost WebDriver response can follow a successful click.
      report.cleanup = "End Chat unverified";
      await page.click(send);
      const current = ".roman-message-assistant[data-current-turn]:not([aria-busy=true])";
      const reply = () => page.evaluate((shop, origin, current, question) => {
        const embed = document.querySelector("roman-ai-assistant");
        if (location.origin !== origin || embed?.dataset.shop !== shop) return false;
        const root = embed.shadowRoot;
        const ownMessage = [...root.querySelectorAll(".roman-message-user .roman-message-text")]
          .some((node) => node.innerText.trim() === question);
        const prose = [...root.querySelectorAll(current + " .roman-rich-text:not(.roman-reply-reservation)")]
          .filter((node) => node.checkVisibility({ visibilityProperty: true }))
          .map((node) => node.innerText).join(" ");
        return ownMessage && /blackout/i.test(prose) && /light/i.test(prose);
      }, shop, origin, current, question);
      await until("settled reply to the submitted question", reply, 100_000);
      report.replyMs = Math.round(performance.now() - start);
      report.observations.push("Current turn has visible settled prose about light and blackout");

      const views = [
        ["cart", "[aria-label='Your Shopify cart']:not([aria-busy=true], :has([role=alert])) :is(.roman-cart-items, p)"],
        ["gallery", "[aria-label='Your gallery']:not([aria-busy=true], :has([role=alert])) #roman-gallery-uploads"],
      ];
      for (const [view, marker] of views) {
        await click(`.roman-view-nav a[href='/${view}']`);
        await find(".roman-chat:not([data-welcome-theme]) " + marker);
        report.observations.push(view + " opened");
      }
      await click(".roman-view-nav a[href='/']");
      await click("button[aria-label='Close assistant']");
      await click("button[aria-expanded=false]", launcher);
      await until("original turn after reopening", reply);
      report.observations.push("Original question and reply survived reopening");
    } finally {
      if (submitted) {
        try {
          await endChat();
        } catch {
          report.cleanup = "End Chat unverified; inspect this test attempt";
        }
      }
    }
    if (report.cleanup !== "End Chat confirmed") throw new Error("Cleanup incomplete.");
    report.status = "PASS";
  } catch (error) {
    report.issue = error.message;
    process.exitCode = 1;
  } finally {
    if (page) {
      try {
        await page.close();
      } catch {
        report.status = "INCOMPLETE";
        report.profileCleanup = "WebDriver session close unverified";
        process.exitCode = 1;
      }
    }
    report.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(report, null, 2));
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--live") {
  try {
    await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  console.log(usage);
  if (args.length && (args.length !== 1 || args[0] !== "--help")) process.exitCode = 1;
}
