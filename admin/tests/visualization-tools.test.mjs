import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cwd } from "node:process";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: "export * from './admin/visualizations/tools.server'; export { ConversationError } from './admin/conversations/errors.server';",
    resolveDir: cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [
    {
      name: "private-media-tools",
      setup(build) {
        build.onResolve(
          { filter: /(?:db|repository|jobs|config)\.server$/ },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
          contents: args.path.includes("db.server")
            ? "export default mock.db;"
            : args.path.includes("config.server")
              ? "export const visualizationsEnabled=()=>mock.enabled;"
              : args.path.includes("jobs.server")
                ? "export const startVisualization=(...args)=>mock.start(...args);"
                : "export const ownedJob=(...args)=>mock.job(...args); export const ownedPhoto=(...args)=>mock.photo(...args); export const photoDto=p=>p; export const renameWindow=(...args)=>mock.rename(...args); export const selectWindow=(...args)=>mock.select(...args);",
        }));
      },
    },
  ],
});

function setup() {
  const owner = randomUUID(),
    conversationId = randomUUID(),
    assistantId = randomUUID(),
    photoId = randomUUID();
  const controller = new AbortController(),
    receipts = new Map(),
    calls = [];
  const photo = {
    id: photoId,
    title: "Kitchen",
    revision: 3,
    width: 1000,
    height: 800,
    createdAt: new Date(),
  };
  const mock = {
    enabled: true,
    linked: true,
    present: true,
    pending: true,
    db: {
      $transaction: async (work) => work(mock.db),
      $queryRaw: async (_, ...ids) => {
        assert.deepEqual(ids, [conversationId, assistantId]);
        return mock.pending ? [{ id: assistantId }] : [];
      },
      conversation: {
        findUnique: async () => ({
          shop: "shop.myshopify.com",
          origin: "https://shop.example",
          status: "active",
          galleryOwnerId: mock.linked ? owner : null,
          selectedWindowPhotoId: mock.selectedWindowPhotoId,
          galleryOwner: { id: owner, revokedAt: null },
        }),
        findFirst: async (input) => {
          calls.push(["active", input]);
          return mock.linked ? {} : null;
        },
      },
      windowPhoto: {
        count: async (input) => {
          calls.push(["count", input]);
          const cutoff = input.where.createdAt?.gt;
          return mock.present && (!cutoff || photo.createdAt > cutoff) ? 1 : 0;
        },
        findMany: async (input) => {
          calls.push(["list", input]);
          const cutoff = input.where.createdAt?.gt;
          return mock.present && (!cutoff || photo.createdAt > cutoff) ? [photo] : [];
        },
      },
      toolInvocation: {
        findUnique: async (input) =>
          receipts.get(
            input.where.conversationId_providerCallId.providerCallId,
          ) ?? null,
        create: async ({ data }) => {
          receipts.set(data.providerCallId, data);
          return data;
        },
        update: async ({ where, data }) => {
          const receipt = [...receipts.values()].find(
            (value) => value.id === where.id,
          );
          Object.assign(receipt, data);
          return receipt;
        },
      },
    },
    photo: async (...args) => {
      calls.push(["photo", args]);
      assert.equal(args[0], owner);
      assert.equal(args[1], photoId);
      return photo;
    },
    job: async (...args) => {
      calls.push(["job", args]);
      assert.equal(args[0], owner);
      if (!mock.present) throw new module.exports.ConversationError(404, "Preview not found.");
    },
    selectedWindowPhotoId: photoId,
    select: async (...args) => {
      await args.pop()(mock.db);
      calls.push(["select", args]);
      return photo;
    },
    rename: async (...args) => {
      const context = args.pop();
      assert.equal(context.conversationId, conversationId);
      await context.assertOwner(mock.db);
      calls.push(["rename", args]);
      if (args[3] !== photo.revision)
        throw new module.exports.ConversationError(409, "This image name changed in another tab.");
      return { ...photo, title: args[2], revision: 4 };
    },
    start: async (...args) => {
      await args.pop()(mock.db);
      calls.push(["start", args]);
      return {
        id: randomUUID(),
        windowId: photoId,
        status: "awaiting_product",
      };
    },
  };
  const module = { exports: {} };
  new Function(
    "module",
    "exports",
    "mock",
    "require",
    bundle.outputFiles[0].text,
  )(module, module.exports, mock, (value) => {
    if (value === "node:crypto") return { randomUUID };
    throw new Error(`Unexpected dependency ${value}`);
  });
  return {
    mock,
    receipts,
    calls,
    owner,
    conversationId,
    assistantId,
    photoId,
    photo,
    controller,
    create: () =>
      module.exports.createVisualizationTurn(
        conversationId,
        assistantId,
        controller.signal,
      ),
  };
}

test("photo tools require an enabled gallery linked to an active conversation", async () => {
  const app = setup();
  app.mock.enabled = false;
  assert.equal(await app.create(), undefined);
  app.mock.enabled = true;
  app.mock.linked = false;
  assert.equal(await app.create(), undefined);
});

test("window listing is owner-scoped and bounded, and terminal cards use current verified IDs", async () => {
  const app = setup(),
    turn = await app.create();
  const list = await turn.execute("list", "list_windows", {
    query: null,
    cursor: null,
  });
  assert.equal(list.windows[0].id, app.photoId);
  const query = app.calls.find(([name]) => name === "list")[1];
  assert.equal(query.where.ownerId, app.owner);
  assert.equal(query.where.uploadStatus, "ready");
  assert.equal(query.where.deletedAt, null);
  assert.equal(query.take, 11);
  const selected = await turn.validatePresentation({
    kind: "windows",
    windowIds: [app.photoId],
  });
  assert.equal(selected.windowIds[0], app.photoId);
  await assert.rejects(
    turn.validatePresentation({ kind: "windows", windowIds: [randomUUID()] }),
    /verified/,
  );
  app.mock.present = false;
  await assert.rejects(
    turn.validatePresentation({ kind: "windows", windowIds: [app.photoId] }),
    /no longer available/,
  );
});

test("cached observations are retrievable and reference cards cannot resurrect deleted photos", async () => {
  const app = setup();
  const observations = { image_kind: "room_photo", summary: "A cream room.", colours: ["cream"], decor_style: [], notable_features: [],
    windows: { visible_count: 0, count_confidence: "low", count_note: "No clear opening.", items: [] }, limitations: ["Window hidden."] };
  Object.assign(app.photo, { analysisStatus: "completed", analysisVersion: "test", analysisQueuedAt: new Date(), analysisStartedAt: new Date(), analysisCompletedAt: new Date(), analysisJson: JSON.stringify(observations) });
  const turn = await app.create();
  const args = { query: null, cursor: null };
  const result = await turn.execute("analysis-list", "list_windows", args);
  assert.deepEqual(result.windows[0].analysis.observations, observations);
  assert.equal((await turn.validatePresentation({ kind: "windows", windowIds: [app.photoId], purpose: "reference" })).purpose, "reference");
  app.mock.present = false;
  const replay = await turn.execute("analysis-list", "list_windows", args);
  assert.deepEqual(replay.windows, []);
  await assert.rejects(turn.validatePresentation({ kind: "windows", windowIds: [app.photoId], purpose: "reference" }), /no longer available/);
});

test("fresh and replayed tool results exclude expired photos before storage cleanup", async () => {
  const app = setup();
  const turn = await app.create();
  const args = { query: null, cursor: null };
  assert.equal((await turn.execute("known-photo", "list_windows", args)).windows[0].id, app.photoId);

  app.photo.createdAt = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const fresh = await turn.execute("aged-photo", "list_windows", args);
  assert.deepEqual(fresh, { windows: [], total: 0, nextCursor: null });
  assert.deepEqual((await turn.execute("known-photo", "list_windows", args)).windows, []);
  await assert.rejects(
    turn.validatePresentation({ kind: "windows", windowIds: [app.photoId] }),
    /no longer available/,
  );
});

test("the advisor can select a verified named saved photo once without dispatching a preview", async () => {
  const app = setup();
  app.mock.selectedWindowPhotoId = randomUUID();
  const turn = await app.create();
  const args = { windowId: app.photoId, title: app.photo.title };
  const unverified = await turn.execute("unknown", "select_window", args);
  assert.match(unverified.error, /known saved window/);
  await turn.execute("find", "list_windows", { query: args.title, cursor: null });
  assert.equal(app.calls.filter(([name]) => name === "select").length, 0);
  const photo = await turn.execute("choose", "select_window", args);
  assert.equal(photo.id, app.photoId);
  assert.equal((await turn.execute("choose", "select_window", args)).id, app.photoId);
  assert.deepEqual(app.calls.filter(([name]) => name === "select"), [
    ["select", [app.owner, app.conversationId, app.photoId, app.photo.title]],
  ]);
  assert.equal(app.calls.filter(([name]) => name === "start").length, 0);
});

test("unknown photo IDs cannot rename or dispatch generation; renaming uses the supplied observed revision", async () => {
  const app = setup(),
    turn = await app.create();
  const refused = await turn.execute("foreign", "rename_window", {
    windowId: randomUUID(),
    title: "Other",
    revision: 3,
  });
  assert.match(refused.error, /known saved window/);
  assert.equal(app.calls.filter(([name]) => name === "rename").length, 0);
  const renamed = await turn.execute("rename", "rename_window", {
    windowId: app.photoId,
    title: "  Nursery  ",
    revision: 3,
  });
  assert.equal(renamed.title, "Nursery");
  assert.deepEqual(app.calls.find(([name]) => name === "rename")[1], [
    app.owner,
    app.photoId,
    "Nursery",
    3,
  ]);
});

test("a Gallery rename after the naming decision conflicts rather than overwriting the customer's title", async () => {
  const app = setup();
  const turn = await app.create();
  const observedRevision = app.photo.revision;
  Object.assign(app.photo, {title: "My daughter's bedroom", revision: observedRevision + 1});
  const result = await turn.execute("inferred-name", "rename_window", {
    windowId: app.photoId, title: "Blush bedroom", revision: observedRevision,
  });
  assert.match(result.error, /name changed/);
  assert.equal(app.photo.title, "My daughter's bedroom");
  assert.equal(app.photo.revision, observedRevision + 1);
  assert.equal(app.calls.find(([name]) => name === "rename")[1][3], observedRevision,
    "the tool must not silently replace the observed revision with a fresh one");
  assert.equal(app.receipts.get("inferred-name").status, "failed");
});

test("rename requires a valid observed revision without guessing it from a newer photo read", async () => {
  for (const revision of [undefined, 0, -1, 1.5, "3"]) {
    const app = setup();
    const turn = await app.create();
    const result = await turn.execute("invalid-revision", "rename_window", {
      windowId: app.photoId, title: "Bedroom", ...(revision === undefined ? {} : {revision}),
    });
    assert.ok(result.error);
    assert.equal(app.calls.filter(([name]) => name === "rename").length, 0);
  }
});

test("generation uses one durable request and no retired cleanup option on replay", async () => {
  const app = setup();
  const turn = await app.create();
  const args = {
    windowId: app.photoId,
    productPath: "/products/blind",
  };
  const job = await turn.execute("create", "create_visualization", args);
  const replay = await turn.execute("create", "create_visualization", args);
  assert.equal(replay.id, job.id);
  assert.deepEqual(app.calls.find(([name]) => name === "job")[1], [app.owner, job.id]);
  app.mock.present = false;
  await assert.rejects(turn.execute("create", "create_visualization", args), /Preview not found/);
  const starts = app.calls.filter(([name]) => name === "start");
  assert.equal(starts.length, 1);
  const [owner, conversationId, request] = starts[0][1];
  assert.equal(owner.id, app.owner);
  assert.equal(conversationId, app.conversationId);
  assert.equal(Object.hasOwn(request, "cleanup"), false);
  assert.equal(request.requestId, app.receipts.get("create").id);
  assert.equal(request.productPath, args.productPath);
});

test("unconfirmed failures are not replayed and cancellation preserves already accepted work", async () => {
  const app = setup(),
    turn = await app.create();
  const args = {
    windowId: app.photoId,
    productPath: "/products/blind",
  };
  app.mock.start = async () => {
    throw new Error("Private provider body");
  };
  const failed = await turn.execute("failed", "create_visualization", args);
  assert.equal(failed.error, "The photo request could not be completed.");
  assert.deepEqual(
    await turn.execute("failed", "create_visualization", args),
    failed,
  );
  app.mock.start = async () => {
    app.controller.abort();
    return { id: randomUUID(), status: "awaiting_product" };
  };
  const accepted = await turn.execute("accepted", "create_visualization", args);
  assert.equal(accepted.status, "awaiting_product");
  assert.equal(app.receipts.get("accepted").status, "complete");
  await assert.rejects(
    turn.execute("after-abort", "list_windows", { query: null, cursor: null }),
    { name: "AbortError" },
  );
  assert.equal(app.receipts.has("after-abort"), false);
});

test("an accepted preview receipt failure is diagnosable and does not repeat the job", async (t) => {
  const app = setup();
  const turn = await app.create();
  const warning = t.mock.method(console, "warn", () => {});
  const update = app.mock.db.toolInvocation.update;
  app.mock.db.toolInvocation.update = async (input) => {
    if (input.data.status === "complete") throw new Error("private SQL details");
    return update(input);
  };
  const args = { windowId: app.photoId, productPath: "/products/blind" };
  const failed = await turn.execute("preview-receipt", "create_visualization", args);
  assert.equal(failed.error, "The photo request could not be completed.");
  assert.deepEqual(await turn.execute("preview-receipt", "create_visualization", args), failed);
  assert.equal(app.calls.filter(([name]) => name === "start").length, 1);
  assert.equal(warning.mock.calls.length, 1);
  const [message, { elapsedMs, ...fields }] = warning.mock.calls[0].arguments;
  assert.equal(message, "[Roman] Accepted preview receipt could not be finalized.");
  assert.deepEqual(fields, {
    requestId: app.receipts.get("preview-receipt").id,
    code: "unexpected_error",
  });
  assert.ok(elapsedMs >= 0);
});

test("a replaced advisor turn cannot reserve, mutate or rewrite a photo tool receipt", async () => {
  const app = setup();
  const turn = await app.create();
  const rename = app.mock.rename;
  app.mock.rename = (...args) => {
    app.mock.pending = false;
    return rename(...args);
  };
  const args = { windowId: app.photoId, title: "Stale title", revision: app.photo.revision };
  await assert.rejects(turn.execute("stale", "rename_window", args), /no longer pending/);
  assert.equal(app.calls.some(([name]) => name === "rename"), false);
  assert.equal(app.receipts.get("stale").completedAt, undefined);
  await assert.rejects(turn.execute("next", "rename_window", args), /no longer pending/);
  assert.equal(app.receipts.has("next"), false);
});
