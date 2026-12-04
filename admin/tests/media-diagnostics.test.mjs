import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { lockSqlResource } from './admin/sql-lock.server';",
      "export { ConversationError } from './admin/conversations/errors.server';",
      "export { mediaRequestDiagnostics, safeMediaFailure } from './admin/visualizations/diagnostics.server';",
    ].join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { ConversationError, lockSqlResource, mediaRequestDiagnostics, safeMediaFailure } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

test("a SQL application-lock refusal can be diagnosed without exposing the lock key", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const diag = mediaRequestDiagnostics("preview_admission", "opaque-request");
  diag.enter("gallery_lock");
  const tx = {
    $queryRaw: async (_, key) => {
      assert.equal(key, "RomanShopInstallation:private-shop");
      return [{ result: -1 }];
    },
  };
  await assert.rejects(lockSqlResource(tx, "RomanShopInstallation:private-shop").catch(diag.rethrow), {
    name: "SqlResourceLockError",
    lockResult: -1,
  });
  assert.equal(warning.mock.calls.length, 1);
  const [label, { elapsedMs, stageElapsedMs, lockElapsedMs, ...fields }] = warning.mock.calls[0].arguments;
  assert.equal(label, "[Roman] Media request encountered an error.");
  assert.deepEqual(fields, {
    operation: "preview_admission", requestId: "opaque-request", stage: "gallery_lock",
    code: "sql_app_lock", lockClass: "RomanShopInstallation", lockResult: -1,
  });
  assert.ok(elapsedMs >= stageElapsedMs && stageElapsedMs >= lockElapsedMs && lockElapsedMs >= 0);

  const refusal = new ConversationError(429, "Gallery limit");
  assert.throws(() => diag.rethrow(refusal), (caught) => caught === refusal);
  assert.equal(warning.mock.calls.length, 1);
});

test("only recognized native codes are included in media failure fields", () => {
  const rawSql = (code) => Object.assign(new Error("private SQL"), {
    name: "PrismaClientKnownRequestError", code: "P2010", meta: { code },
  });
  assert.deepEqual(safeMediaFailure(rawSql(1205)), { code: "P2010", sqlCode: "1205" });
  assert.deepEqual(safeMediaFailure(rawSql("private SQL input")), { code: "P2010" });
  assert.deepEqual(safeMediaFailure(Object.assign(new Error("private photo path"), { code: "EIO" })), { code: "EIO" });
  assert.deepEqual(safeMediaFailure(Object.assign(new Error("private URL"), { code: "private token" })), { code: "unexpected_error" });
});
