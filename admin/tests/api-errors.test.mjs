import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, beforeEach, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents: "export * from './admin/api-errors/repository.server';",
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
const viewBundle = await build({
  stdin: {
    contents: "export { ApiErrorsView } from './admin/api-errors/ApiErrorViews';",
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["react", "react/jsx-runtime"],
});
let fixture;
let database;
let repository;

function loadRepository(client) {
  const module = { exports: {} };
  new Function("require", "module", "exports", "global", bundled.outputFiles[0].text)(
    require, module, module.exports, { prismaGlobal: client },
  );
  return module.exports;
}

before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
  });
  repository = loadRepository(database);
});

beforeEach(async () => {
  await database.apiIncident.deleteMany();
});

after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
});

test("availability transitions create one durable open interval and close it on recovery", async () => {
  assert.equal(await repository.getApiAvailability(), "healthy");
  await repository.setApiAvailability("fallback");
  await repository.setApiAvailability("fallback");
  assert.equal(await database.apiIncident.count(), 1);
  assert.equal(await repository.getApiAvailability(), "fallback");
  await repository.setApiAvailability("outage");
  assert.equal(await repository.getApiAvailability(), "outage");
  await repository.setApiAvailability("outage");
  let rows = await database.apiIncident.findMany({ orderBy: { startedAt: "asc" } });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.kind).sort(), ["fallback", "outage"]);
  assert.equal(rows.filter((row) => row.endedAt === null).length, 1);
  await assert.rejects(
    database.apiIncident.create({
      data: {
        id: randomUUID(),
        kind: "fallback",
        startedAt: new Date(),
        startedDayUtc: new Date().toISOString().slice(0, 10),
      },
    }),
    /Unique constraint failed/,
  );
  await repository.setApiAvailability("healthy");
  await repository.setApiAvailability("healthy");
  assert.equal(await repository.getApiAvailability(), "healthy");
  rows = await database.apiIncident.findMany();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.endedAt instanceof Date));
});

test("report groups global fallback and outage starts and exposes only categorical data", async () => {
  const day = new Date().toISOString().slice(0, 10);
  await repository.setApiAvailability("fallback");
  await repository.setApiAvailability("outage");
  const report = await repository.getApiErrorReport({ from: day, to: day });
  assert.deepEqual(report.totals, { fallback: 1, outage: 1 });
  assert.deepEqual(report.days, [{ day, fallback: 1, outage: 1 }]);
  assert.equal(report.current.state, "outage");
  assert.equal(report.incidents.length, 2);
  assert.doesNotMatch(JSON.stringify(report), /shop|conversation|prompt|token|secret/i);
  const earlier = repository.readApiErrorRange(
    new URLSearchParams(),
    new Date("2026-09-23T14:00:00.000Z"),
  );
  assert.deepEqual(earlier, { from: "2026-08-25", to: "2026-09-23" });
});

test("concurrent incident writers converge without overlapping open intervals", async () => {
  for (const state of ["fallback", "outage", "healthy"]) {
    await Promise.all(Array.from({ length: 6 }, () => repository.setApiAvailability(state)));
    assert.equal(await repository.getApiAvailability(), state);
  }

  const rows = await database.apiIncident.findMany({ orderBy: { startedAt: "asc" } });
  assert.equal(rows.length, 2);
  const fallback = rows.find(({ kind }) => kind === "fallback");
  const outage = rows.find(({ kind }) => kind === "outage");
  assert.equal(fallback.endedAt.getTime(), outage.startedAt.getTime());
  assert.ok(outage.endedAt >= outage.startedAt);
});

async function makeProbeDue(probeAfter = new Date(0)) {
  const result = await database.apiIncident.updateMany({
    where: { endedAt: null },
    data: { probeAfter },
  });
  assert.equal(result.count, 1);
}

test("concurrent probe claims elect one owner and failed attempts share capped backoff", async (t) => {
  const peerClient = new PrismaClient({ datasourceUrl: fixture.url });
  t.after(() => peerClient.$disconnect());
  const peer = loadRepository(peerClient);
  await repository.setApiAvailability("outage");
  // An incident that predates the lease migration has no scheduled probe time.
  await makeProbeDue(null);
  const claims = await Promise.all([repository.claimApiProbe(), peer.claimApiProbe()]);
  const winners = claims.filter((claim) => claim !== null);
  assert.equal(winners.length, 1);
  let claim = winners[0];
  assert.equal(claim.kind, "outage");

  for (const delayMs of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    const result = await repository.finishApiProbe(claim, null);
    assert.equal(result.state, "outage");
    assert.equal(result.delayMs, delayMs);
    assert.equal(await peer.claimApiProbe(), null);
    await makeProbeDue();
    const next = await peer.claimApiProbe();
    assert.ok(next);
    assert.notEqual(next.token, claim.token);
    claim = next;
  }

  assert.equal((await repository.finishApiProbe(claim, "healthy")).state, "healthy");
  assert.equal(await repository.getApiAvailability(), "healthy");
  assert.equal(await repository.claimApiProbe(), null);
  assert.equal(await database.apiIncident.count(), 1);
});

test("expired probes cannot publish recovery before or after another worker takes the lease", async () => {
  await repository.setApiAvailability("outage");
  await makeProbeDue();
  const first = await repository.claimApiProbe();
  assert.ok(first);
  await makeProbeDue();
  assert.equal((await repository.finishApiProbe(first, "healthy")).state, "outage");

  const second = await repository.claimApiProbe();
  assert.ok(second);
  assert.notEqual(first.token, second.token);
  assert.equal((await repository.finishApiProbe(first, "healthy")).state, "outage");
  assert.equal((await repository.finishApiProbe(second, "fallback")).state, "fallback");
  assert.equal(await repository.getApiAvailability(), "fallback");
});

test("new incidents fence earlier recovery and stale availability writes return the current state", async () => {
  assert.equal(await repository.setApiAvailability("fallback", "healthy"), "fallback");
  await makeProbeDue();
  const claim = await repository.claimApiProbe();
  assert.ok(claim);
  assert.equal(await repository.setApiAvailability("outage", "fallback"), "outage");
  assert.equal(await repository.setApiAvailability("fallback", "healthy"), "outage");
  assert.equal((await repository.finishApiProbe(claim, "healthy")).state, "outage");
  assert.equal(await repository.getApiAvailability(), "outage");
  assert.equal(await database.apiIncident.count(), 2);
});

test("dashboard presents an accessible outage chart and the selected UTC date range", async () => {
  const day = new Date().toISOString().slice(0, 10);
  await repository.setApiAvailability("fallback");
  await repository.setApiAvailability("outage");
  const report = await repository.getApiErrorReport({ from: day, to: day });
  const module = { exports: {} };
  new Function("require", "module", "exports", viewBundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  const html = renderToStaticMarkup(
    createElement(module.exports.ApiErrorsView, { report }),
  );
  assert.match(html, /Roman is currently unavailable/);
  assert.match(html, /role="img"/);
  assert.match(html, /1 fallback periods and 1 complete outages/);
  assert.match(html, /name="from"[^>]*value="\d{4}-\d{2}-\d{2}"/);
  assert.match(html, /name="to"[^>]*value="\d{4}-\d{2}-\d{2}"/);
  assert.match(html, /Complete outage/);
});

test("date filters reject malformed, duplicate and oversized ranges", () => {
  for (const query of [
    "from=2026-02-30&to=2026-03-01",
    "from=2026-09-24&to=2026-09-23",
    "from=2025-01-01&to=2026-09-23",
    "from=2026-09-01&from=2026-09-02&to=2026-09-23",
    "from=&to=2026-09-23",
  ])
    assert.throws(
      () => repository.readApiErrorRange(new URLSearchParams(query)),
      RangeError,
      query,
    );
});

test("API Errors checks the authenticated shop before reading its service-wide report", async () => {
  const route = await build({
    stdin: {
      contents: "export { loader } from './admin/routes/app.api-errors.tsx';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    plugins: [{
      name: "api-errors-route-boundary",
      setup(build) {
        build.onResolve(
          { filter: /(?:shopify\.server|api-errors\/repository\.server|api-errors\/ApiErrorViews|^react-router$|^@shopify\/shopify-app-react-router\/server$)/ },
          (args) => ({ path: args.path, namespace: "mock" }),
        );
        build.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: args.path.endsWith("shopify.server")
            ? "export const authenticate={admin:(request)=>global.routeMock.authenticate(request)};"
            : args.path.endsWith("repository.server")
              ? "export const readApiErrorRange=(params)=>({from:params.get('from'),to:params.get('to')}); export const getApiErrorReport=(range)=>global.routeMock.report(range);"
              : args.path === "react-router"
                ? "export const data=(value,init)=>({value,init}); export const useLoaderData=()=>{}; export const useRevalidator=()=>{};"
                : args.path.endsWith("ApiErrorViews")
                  ? "export const ApiErrorsView=()=>null;"
                  : "export const boundary={headers:()=>({})};",
        }));
      },
    }],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", route.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  const calls = [];
  let shop = "hd-dev-multi.myshopify.com";
  global.routeMock = {
    authenticate: async (request) => {
      calls.push(["authenticate", request.url]);
      return { session: { shop } };
    },
    report: async (range) => {
      calls.push(["report", range]);
      return { range };
    },
  };
  try {
    const request = new Request("https://roman.example/app/api-errors?from=2026-09-01&to=2026-09-23&shop=hd-dev-multi.myshopify.com");
    const result = await module.exports.loader({ request });
    assert.deepEqual(calls.map(([name]) => name), ["authenticate", "report"]);
    assert.deepEqual(result.value, { range: { from: "2026-09-01", to: "2026-09-23" } });
    assert.equal(result.init.headers["Cache-Control"], "no-store");
    shop = "other.myshopify.com";
    calls.length = 0;
    await assert.rejects(module.exports.loader({ request }), (error) => error.status === 403);
    assert.deepEqual(calls, [["authenticate", request.url]]);
  } finally {
    delete global.routeMock;
  }
});
