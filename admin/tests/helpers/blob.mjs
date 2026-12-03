import { randomUUID } from "node:crypto";
import process from "node:process";
import { BlobServiceClient } from "@azure/storage-blob";

// These tests exercise only feature gating and SQL metadata. Any accidental
// media access fails locally rather than touching the emulator or a live store.
export const metadataOnlyMediaEnv = {
  ROMAN_BLOB_CONNECTION_STRING: "DefaultEndpointsProtocol=http;AccountName=romantest;AccountKey=cm9tYW4tdGVzdA==;BlobEndpoint=http://127.0.0.1:1/romantest;",
  ROMAN_BLOB_CONTAINER: "roman-metadata-only",
  ROMAN_BLOB_SERVICE_URL: "",
};

function testConnectionString() {
  const connectionString = process.env.ROMAN_TEST_BLOB_CONNECTION_STRING?.trim();
  const parts = connectionString?.replace(/;$/, "").split(";") ?? [];
  const properties = new Map(parts.map(part => {
    const at = part.indexOf("=");
    return [part.slice(0, at), part.slice(at + 1)];
  }));
  const account = properties.get("AccountName");
  const endpoint = properties.get("BlobEndpoint");
  if (
    parts.length !== 4 || properties.size !== 4 ||
    properties.get("DefaultEndpointsProtocol") !== "http" ||
    !account || !/^[a-z0-9]{3,24}$/.test(account) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(properties.get("AccountKey") ?? "") ||
    !endpoint || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/[a-z0-9]+\/?$/.test(endpoint) ||
    !URL.canParse(endpoint) || new URL(endpoint).pathname.replace(/\/$/, "") !== `/${account}`
  ) {
    throw new Error("Set ROMAN_TEST_BLOB_CONNECTION_STRING to an explicit loopback Azurite account connection string.");
  }
  return connectionString;
}

/** Own exactly one private random fixture container, never the app container. */
export async function createTestMedia() {
  const connectionString = testConnectionString();
  const name = `roman-test-${randomUUID()}`;
  const client = BlobServiceClient.fromConnectionString(connectionString, {
    retryOptions: { maxTries: 1 },
  });
  const container = client.getContainerClient(name);
  await container.create({ abortSignal: AbortSignal.timeout(10_000) });
  return {
    container,
    env: {
      ROMAN_BLOB_CONNECTION_STRING: connectionString,
      ROMAN_BLOB_CONTAINER: name,
      ROMAN_BLOB_SERVICE_URL: "",
    },
    async dispose() {
      await container.deleteIfExists({ abortSignal: AbortSignal.timeout(10_000) });
    },
  };
}
