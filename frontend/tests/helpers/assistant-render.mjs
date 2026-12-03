import assert from "node:assert/strict";
import { cwd } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { preactAliases } from "../../preact-aliases.mjs";

const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from "react-dom/client";
      import { AssistantApp } from "./frontend/src/app";
      export function mount(container, props) {
        const root = createRoot(container);
        root.render(<AssistantApp {...props} />);
        return () => root.unmount();
      }
    `,
    resolveDir: cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "AssistantRender",
  platform: "browser",
  jsx: "automatic",
  jsxImportSource: "preact",
  alias: preactAliases,
  define: { "process.env.NODE_ENV": '"production"' },
});

export async function until(condition, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail(message);
}

export async function renderAssistant(t, window, props) {
  const errors = [];
  window.console.error = (...details) => errors.push(details);
  window.eval(`${bundle.outputFiles[0].text};window.AssistantRender=AssistantRender;`);
  const container = window.document.querySelector("roman-ai-assistant").attachShadow({ mode: "open" });
  let dispose;
  async function unmount() {
    const cleanup = dispose;
    dispose = undefined;
    await cleanup?.();
  }
  t.after(async () => {
    try {
      await unmount();
      assert.deepEqual(errors, []);
    } finally {
      window.close();
    }
  });
  dispose = window.AssistantRender.mount(container, {
    ...props,
    logoUrl: "/roman-logo.svg",
    onReady: () => {},
    onError: (error) => errors.push(error),
  });
  await until(() => container.querySelector(".roman-chat") || errors.length, "Assistant did not mount");
  assert.deepEqual(errors, []);
  const tab = (name) => [...container.querySelectorAll(".roman-view-nav a")].find((link) => link.textContent === name);
  async function select(name) {
    tab(name).click();
    await until(() => tab(name).getAttribute("aria-current") === "page", `${name} did not become active`);
  }
  return { container, select, unmount };
}
