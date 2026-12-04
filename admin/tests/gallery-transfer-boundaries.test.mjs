import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { cwd } from "node:process";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const routeMocks = {
  auth: ["authenticateGallery", "forgetGallery", "linkGalleryConversation", "allowedOrigin"],
  repository: [
    "checkGalleryUploadAdmission", "deleteVisualization", "deleteWindow", "gallerySnapshot",
    "jobDto", "ownedJob", "productVisualizations", "readGalleryAsset", "renameWindow",
    "saveWindow", "selectWindow", "uploadStatus",
  ],
  config: ["visualizationsEnabled"],
  "photo-metadata": ["photoDto"],
  jobs: ["claimPreparation", "completePreparation", "startVisualization"],
  "admission-metrics": ["measureAdmission"],
};
const bundle = await build({
  stdin: {
    contents: [
      "export { action as upload, loader as gallery } from './admin/routes/api.gallery.$ownerId.$operation';",
      "export { loader as media } from './admin/routes/api.gallery.$ownerId.media.$assetType.$assetId';",
      "export { beginGalleryTransfer } from './admin/visualizations/transfers.server';",
      "export { downloadMediaBlob, MAX_MEDIA_BYTES } from './admin/visualizations/blob-client.server.mjs';",
      "export { ConversationError } from './admin/conversations/errors.server';",
      "export { GALLERY_UPLOAD_CHAT_HEADER } from './shared/visualizations';",
    ].join("\n"),
    resolveDir: cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@azure/identity", "@azure/storage-blob"],
  plugins: [{
    name: "gallery-transfer-boundaries",
    setup(plugin) {
      plugin.onResolve(
        { filter: /^\.\/auth\.server$|^\.\.\/(?:db|(?:visualizations|conversations)\/(?:auth|repository|config|image|photo-metadata|jobs|admission-metrics))\.server$/ },
        ({ path }) => ({ path: path.split("/").at(-1).replace(".server", ""), namespace: "mock" }),
      );
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
        let contents = (routeMocks[path] ?? [])
          .map((name) => `export const ${name} = (...args) => mock.${name}(...args);`)
          .join("\n");
        if (path === "db") contents += "\nexport default {};";
        if (path === "auth") contents += "\nexport const UUID_PATTERN = /^[0-9a-f-]+$/;";
        if (path === "image") contents += "\nexport class ImageValidationError extends Error {}";
        return { contents };
      });
    },
  }],
});

const shop = "dev-one.example";
const origin = "https://dev-one.example";
const require = createRequire(import.meta.url);
function fixture() {
  const owner = { id: randomUUID(), shop, origin };
  const chatId = randomUUID();
  const token = "c".repeat(43);
  const assetId = randomUUID();
  const calls = [];
  let now = 1000;
  const mock = {
    allowedOrigin: (request) => request.headers.get("Origin") === origin ? origin : undefined,
    authenticateGallery: async (request, ownerId) => {
      calls.push("gallery");
      assert.equal(ownerId, owner.id);
      return owner;
    },
    visualizationsEnabled: (shopName) => {
      calls.push("enabled");
      assert.equal(shopName, shop);
      return true;
    },
    linkGalleryConversation: async (identity, id, chatToken) => {
      calls.push("chat");
      assert.equal(identity, owner);
      assert.equal(id, chatId);
      assert.equal(chatToken, token);
      return id;
    },
    checkGalleryUploadAdmission: async (identity, id) => {
      calls.push("admission");
      assert.equal(identity, owner);
      assert.equal(id, chatId);
    },
    saveWindow: async (identity, id, input) => {
      calls.push("save");
      assert.equal(identity, owner);
      assert.equal(id, chatId);
      assert.equal(input.signal.aborted, false);
      assert.equal(input.title, "Kitchen");
      assert.equal(input.contentType, "image/jpeg");
      assert.equal(input.consent, true);
      assert.deepEqual([...input.bytes], [7, 8, 9]);
      return { id: assetId };
    },
    readGalleryAsset: async (ownerId, kind, id, signal) => {
      calls.push("read");
      assert.equal(ownerId, owner.id);
      assert.equal(kind, "window");
      assert.equal(id, assetId);
      assert.equal(signal.aborted, false);
      return { bytes: Buffer.from([1, 2, 3]) };
    },
  };
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    AbortSignal, Buffer, File, Headers, ReadableStream, Request, Response, URL, require,
    process: { env: {} },
    Date: class extends Date { static now() { return now; } },
    module, exports: module.exports, mock,
  });
  const api = module.exports;
  const uploadArgs = (options = {}) => {
    const headers = new Headers({ Origin: origin });
    if (options.chat !== false) headers.set(api.GALLERY_UPLOAD_CHAT_HEADER, `${chatId}.${token}`);
    let body = options.body;
    if (body) headers.set("Content-Type", "multipart/form-data; boundary=fixture");
    else {
      body = new FormData();
      body.set("requestId", randomUUID());
      body.set("title", "Kitchen");
      body.set("consent", "true");
      body.set("photo", new File([Uint8Array.from([7, 8, 9])], "room.jpg", { type: "image/jpeg" }));
    }
    const request = new Request("https://roman.example/api/gallery/upload", {
      method: "POST", headers, body, duplex: "half", signal: options.signal,
    });
    return { request, params: { ownerId: owner.id, operation: "upload" } };
  };
  const mediaArgs = (signal) => ({
    request: new Request("https://roman.example/api/gallery/media", { headers: { Origin: origin }, signal }),
    params: { ownerId: owner.id, assetId, assetType: "window" },
  });
  return { api, calls, owner, mock, uploadArgs, mediaArgs, nextMinute: () => { now += 60_000; } };
}
const limited = (error) => error.status === 429;

test("upload preflights advertise the chat header only for the upload operation", async () => {
  const { api, calls, owner } = fixture();
  const request = new Request("https://roman.example/api/gallery/upload", {
    method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Headers": api.GALLERY_UPLOAD_CHAT_HEADER },
  });
  const upload = await api.gallery({ request, params: { ownerId: owner.id, operation: "upload" } });
  assert.equal(upload.status, 204);
  assert.equal(upload.headers.get("access-control-allow-origin"), origin);
  assert.ok(upload.headers.get("access-control-allow-headers").includes(api.GALLERY_UPLOAD_CHAT_HEADER));
  const list = await api.gallery({ request, params: { ownerId: owner.id, operation: "list" } });
  assert.ok(!list.headers.get("access-control-allow-headers").includes(api.GALLERY_UPLOAD_CHAT_HEADER));
  assert.deepEqual(calls, []);
});

test("disabled, unauthorized, and quota-denied uploads return before consuming a photo", async () => {
  for (const refusal of ["disabled", "missing-chat", "invalid-chat", "quota"]) {
    const { api, calls, mock, uploadArgs } = fixture();
    let reads = 0;
    if (refusal === "disabled") mock.visualizationsEnabled = () => false;
    if (refusal === "invalid-chat") mock.linkGalleryConversation = async () => {
      throw new api.ConversationError(401, "Unrecognized chat.");
    };
    if (refusal === "quota") mock.checkGalleryUploadAdmission = async () => {
      throw new api.ConversationError(429, "Quota exhausted.");
    };
    const body = new ReadableStream({ pull(controller) { reads++; controller.close(); } }, { highWaterMark: 0 });
    const response = await api.upload(uploadArgs({ body, chat: refusal !== "missing-chat" }));
    const status = { disabled: 503, "missing-chat": 401, "invalid-chat": 401, quota: 429 }[refusal];
    assert.equal(response.status, status, refusal);
    assert.equal(reads, 0, refusal);
    assert.ok(!calls.includes("save"), refusal);
  }
});

test("authorized upload still forwards the validated consent, metadata, and image to save", async () => {
  const { api, calls, uploadArgs } = fixture();
  const response = await api.upload(uploadArgs());
  assert.equal(response.status, 200);
  assert.equal(typeof (await response.json()).id, "string");
  assert.deepEqual(calls, ["gallery", "enabled", "chat", "admission", "save"]);
});

test("an eleventh concurrent upload from the same shop gets a retryable busy receipt before photo intake", async () => {
  const { api, calls, owner, uploadArgs } = fixture();
  const held = Array.from({ length: 10 }, () => api.beginGalleryTransfer({ ...owner, id: randomUUID() }, "upload"));
  let reads = 0;
  try {
    const body = new ReadableStream({ pull(controller) { reads++; controller.close(); } }, { highWaterMark: 0 });
    const response = await api.upload(uploadArgs({ body }));
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, "gallery_upload_busy");
    assert.equal(reads, 0);
    assert.deepEqual(calls, ["gallery", "enabled", "chat"]);
  } finally {
    for (const transfer of held) transfer.release();
  }
  assert.equal((await api.upload(uploadArgs())).status, 200);
});

test("the ten upload slots per process are shared across shops", () => {
  const { api, owner } = fixture();
  const held = [];
  const take = (shop) => held.push(api.beginGalleryTransfer({ ...owner, shop, id: randomUUID() }, "upload"));
  try {
    for (let i = 0; i < 5; i++) {
      take(owner.shop);
      take("dev-two.example");
    }
    assert.throws(() => take("dev-three.example"), limited);
  } finally {
    for (const transfer of held) transfer.release();
  }
  api.beginGalleryTransfer(owner, "upload").release();
});

test("aborting admitted upload intake cancels its reader and releases the active slot", async () => {
  const { api, calls, uploadArgs } = fixture();
  const pulled = Promise.withResolvers();
  const controller = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    pull() { pulled.resolve(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const upload = api.upload(uploadArgs({ body, signal: controller.signal }));
  await pulled.promise;
  assert.equal((await api.upload(uploadArgs())).status, 429);
  controller.abort();
  assert.equal((await upload).status, 400);
  assert.equal(cancelled, true);
  assert.ok(!calls.includes("save"));
  assert.equal((await api.upload(uploadArgs())).status, 200);
});

test("transfer permits cap simultaneous work per owner, shop, and process", () => {
  const { api, owner } = fixture();
  const held = [];
  const take = (identity) => held.push(api.beginGalleryTransfer(identity, "download"));
  try {
    for (let i = 0; i < 6; i++) take(owner);
    assert.throws(() => take(owner), limited);
    for (let i = 0; i < 6; i++) take({ ...owner, id: randomUUID() });
    assert.throws(() => take({ ...owner, id: randomUUID() }), limited);
    for (let i = 0; i < 4; i++) take({ ...owner, id: randomUUID(), shop: "dev-two.example" });
    assert.throws(() => take({ ...owner, id: randomUUID(), shop: "dev-three.example" }), limited);
  } finally {
    for (const transfer of held) transfer.release();
  }
  api.beginGalleryTransfer(owner, "download").release();
});

test("transfer byte and request allowances reset by minute, while completed small reads refund unused bytes", () => {
  const { api, owner, nextMinute } = fixture();
  for (let i = 0; i < 12; i++) api.beginGalleryTransfer(owner, "download").release();
  assert.throws(() => api.beginGalleryTransfer(owner, "download"), limited);
  nextMinute();
  for (let i = 0; i < 120; i++) {
    const permit = api.beginGalleryTransfer(owner, "download");
    permit.recordBytes(1024);
    permit.release();
  }
  assert.throws(() => api.beginGalleryTransfer(owner, "download"), limited);
  nextMinute();
  api.beginGalleryTransfer(owner, "download").release();
});

test("a private read withheld after revocation exposes no bytes", async () => {
  const { api, calls, mock, mediaArgs } = fixture();
  const authenticate = mock.authenticateGallery;
  mock.authenticateGallery = async (...args) => {
    const owner = await authenticate(...args);
    if (calls.includes("read")) throw new api.ConversationError(410, "Gallery was closed.");
    return owner;
  };
  const response = await api.media(mediaArgs());
  assert.deepEqual(calls, ["gallery", "read", "gallery"]);
  assert.equal(response.status, 410);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(await response.text(), "");
});

test("download response keeps its permit through streaming and releases it on abort", async () => {
  const { api, mediaArgs } = fixture();
  const controller = new AbortController();
  const first = await api.media(mediaArgs(controller.signal));
  const held = await Promise.all(Array.from({ length: 5 }, () => api.media(mediaArgs())));
  try {
    assert.ok(held.every((response) => response.status === 200));
    assert.equal((await api.media(mediaArgs())).status, 429);
    const reader = first.body.getReader();
    assert.deepEqual([...(await reader.read()).value], [1, 2, 3]);
    controller.abort();
    await assert.rejects(reader.read(), { name: "AbortError" });
    const resumed = await api.media(mediaArgs());
    assert.equal(resumed.status, 200);
    assert.deepEqual([...new Uint8Array(await resumed.arrayBuffer())], [1, 2, 3]);
  } finally {
    controller.abort();
    for (const response of held) await response.body?.cancel();
  }
});

test("Blob reads propagate abort and destroy a stalled storage stream", async () => {
  const { api } = fixture();
  const controller = new AbortController();
  const reading = Promise.withResolvers();
  const stream = new Readable({ read() { reading.resolve(); } });
  let storageSignal;
  const blob = {
    async download(_offset, _count, options) {
      storageSignal = options.abortSignal;
      return { contentLength: 3, contentType: "image/jpeg", readableStreamBody: stream };
    },
  };
  const pending = api.downloadMediaBlob(blob, controller.signal);
  await reading.promise;
  const rejected = assert.rejects(pending);
  controller.abort();
  await rejected;
  assert.equal(storageSignal.aborted, true);
  assert.equal(stream.destroyed, true);
});
