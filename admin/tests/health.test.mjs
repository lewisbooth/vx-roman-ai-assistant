import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["admin/routes/health.ready.ts"], bundle: true, format: "cjs", platform: "node", write: false,
  plugins: [{
    name: "health-dependencies",
    setup(build) {
      build.onResolve({ filter: /db\.server$|blob-client\.server\.mjs$/ }, ({ path }) => ({ path, namespace: "dependency" }));
      build.onLoad({ filter: /.*/, namespace: "dependency" }, ({ path }) => ({
        contents: path.endsWith("db.server")
          ? "export default { $queryRaw: () => deps.sql() };"
          : "export const ensurePrivateMediaContainer = () => deps.blob();",
      }));
    },
  }],
});

function route(deps) {
  const module = { exports: {} };
  let now = 0;
  let deadline;
  runInNewContext(bundle.outputFiles[0].text, {
    module, deps, Response, AbortSignal,
    Date: { now: () => now },
    setTimeout: (callback) => { deadline = callback; },
    clearTimeout: () => { deadline = undefined; },
  });
  return {
    load: module.exports.loader,
    advance: () => { now += 60_000; },
    timeOut: () => deadline(),
  };
}

test("readiness hides dependency failures, caches the result and recovers after either dependency returns", async () => {
  for (const unavailable of ["sql", "blob"]) {
    let available = false;
    const calls = [];
    const check = async (name) => {
      calls.push(name);
      if (!available && name === unavailable) throw new Error("private connection detail");
    };
    const probe = route({ sql: () => check("sql"), blob: () => check("blob") });
    for (const response of await Promise.all([probe.load(), probe.load()])) {
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }
    available = true;
    assert.equal((await probe.load()).status, 503);
    assert.deepEqual(calls, ["sql", "blob"]);
    probe.advance();
    assert.equal((await probe.load()).status, 200);
    assert.deepEqual(calls, ["sql", "blob", "sql", "blob"]);
  }
});

test("a stalled dependency returns 503 and cannot accumulate overlapping checks", async () => {
  let sqlCalls = 0;
  let release;
  const probe = route({ sql: () => { sqlCalls++; return new Promise((resolve) => { release = resolve; }); }, blob: async () => {} });
  const pending = probe.load();
  probe.timeOut();
  assert.equal((await pending).status, 503);
  probe.advance();
  assert.equal((await probe.load()).status, 503);
  assert.equal(sqlCalls, 1);
  release();
});
