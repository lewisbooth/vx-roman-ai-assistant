// ChromeDriver creates a temporary profile with isolated storefront storage.
export async function openChromeSession(endpoint = "http://127.0.0.1:9515") {
  const origin = new URL(endpoint);
  if (
    origin.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname) ||
    origin.href !== origin.origin + "/"
  ) throw new Error("Point WebDriver at a loopback ChromeDriver origin.");

  async function request(method, path, body) {
    const response = await fetch(origin.origin + path, {
      method,
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    const { value } = await response.json();
    // Driver messages can contain URLs, page contents or local file paths.
    if (!response.ok) throw new Error(`WebDriver returned HTTP ${response.status} (${value?.error ?? "unknown error"}).`);
    return value;
  }

  const { sessionId, capabilities } = await request("POST", "/session", {
    capabilities: { alwaysMatch: {
      browserName: "chrome",
      timeouts: { pageLoad: 30_000 },
      "goog:chromeOptions": { args: ["--headless=new", "--window-size=1280,900"] },
    } },
  });
  const session = "/session/" + encodeURIComponent(sessionId);
  const elementPath = (element) => {
    const id = element?.["element-6066-11e4-a52e-4f735466cecf"];
    if (typeof id !== "string") throw new Error("WebDriver did not return an element.");
    return session + "/element/" + encodeURIComponent(id);
  };

  return {
    browserVersion: capabilities.browserVersion,
    navigate: (url) => request("POST", session + "/url", { url }),
    evaluate: (fn, ...args) => request("POST", session + "/execute/sync", {
      script: `return (${fn.toString()})(...arguments)`, args,
    }),
    click: (element) => request("POST", elementPath(element) + "/click", {}),
    sendKeys: (element, text) => request("POST", elementPath(element) + "/value", { text }),
    close: () => request("DELETE", session),
  };
}
