import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { parse } from "smol-toml";

function releaseArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      version: { type: "string" },
      prepared: { type: "string" },
      "no-release": { type: "boolean" },
    },
  });
  if (!values.config || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(values.config)) {
    throw new Error("Select the named Shopify registration with --config <name>.");
  }
  if ((values.version !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values.version)) ||
      (values.prepared !== undefined && (!values.prepared || !values.version))) {
    throw new Error("Supply a valid --version <label> and a promotion.json path for --prepared.");
  }
  if (values.config !== "local" && !values.prepared) {
    throw new Error("Select this environment's promoted artifacts with --prepared <promotion.json>.");
  }
  return values;
}

export function verifyShopifyTarget(config, clientId, origin) {
  if (!clientId || !/^[a-f\d]{32}$/i.test(clientId) || config.client_id !== clientId) {
    throw new Error("The selected Shopify registration must match the environment's SHOPIFY_API_KEY.");
  }
  const url = URL.canParse(origin) ? new URL(origin) : undefined;
  if (!url || url.protocol !== "https:" || url.origin !== origin ||
      /(^|\.)(example\.(com|org|net)|localhost|invalid)$/.test(url.hostname) ||
      config.application_url?.replace(/\/$/, "") !== origin) {
    throw new Error("The selected application_url must match the environment's public HTTPS SHOPIFY_APP_URL origin.");
  }
  const callbacks = config.auth?.redirect_urls;
  if (!Array.isArray(callbacks) || callbacks.length !== 1 || callbacks[0] !== origin + "/auth/callback") {
    throw new Error("Point the Shopify OAuth callback at this environment's /auth/callback.");
  }
}

export async function storefrontHashes(directory, relative = "") {
  const hashes = Object.create(null);
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const name = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(hashes, await storefrontHashes(directory, name));
    else if (entry.isFile()) {
      hashes[name] = createHash("sha256").update(await readFile(path.join(directory, name))).digest("hex");
    } else throw new Error("The storefront package must contain only directories and regular files.");
  }
  return hashes;
}

export function verifyPreparedStorefront(manifest, commit, files, target) {
  if (manifest.status !== "artifacts-prepared" || !["dev", "sit", "production"].includes(manifest.environment) ||
      manifest.shopifyConfig !== target.config || manifest.intendedShopifyVersion !== target.version ||
      manifest.shopifyRegistration !== target.clientId || !/^sha256:[a-f0-9]{64}$/.test(manifest.imageDigest)) {
    throw new Error("The selected Shopify target and version must match the environment promotion record.");
  }
  if (!/^[a-f0-9]{40}$/.test(commit) || manifest.sourceCommit !== commit) {
    throw new Error("Check out the source revision recorded in the environment promotion.");
  }
  const entries = Object.entries(files);
  const expected = manifest.storefrontFiles;
  if (!expected || !entries.length || Object.keys(expected).length !== entries.length ||
      entries.some(([name, hash]) => expected[name] !== hash)) {
    throw new Error("Extract the exact storefront files from the approved CI artifact.");
  }
}

function run(command, args) {
  // All arguments passed to a Windows .cmd shim below are flags or validated release identifiers.
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + " failed.");
}

export async function release(args) {
  const options = releaseArgs(args);
  let local = {};
  if (options.config === "local") {
    try { local = parseEnv(await readFile(".env", "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const clientId = process.env.SHOPIFY_API_KEY ?? local.SHOPIFY_API_KEY;
  const origin = process.env.SHOPIFY_APP_URL ?? local.SHOPIFY_APP_URL;
  const config = parse(await readFile("shopify.app." + options.config + ".toml", "utf8"));
  verifyShopifyTarget(config, clientId, origin);

  if (options.prepared) {
    const manifest = JSON.parse(await readFile(options.prepared, "utf8"));
    const git = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
    if (git.status !== 0) throw new Error("Cannot identify the checked-out source revision.");
    const files = await storefrontHashes("extensions/vx-roman-ai-assistant");
    verifyPreparedStorefront(manifest, git.stdout.trim(), files, { config: options.config, version: options.version, clientId });
  } else {
    run("npm", ["run", "check"]);
    run("npm", ["run", "build:frontend"]);
  }
  const target = ["--config", options.config, "--client-id", clientId, "--path", "."];
  run("shopify", ["app", "config", "validate", ...target, "--json"]);
  const flags = options.version ? ["--version", options.version] : [];
  if (options["no-release"]) flags.push("--no-release");
  run("shopify", ["app", "deploy", ...target, ...flags]);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  release(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
