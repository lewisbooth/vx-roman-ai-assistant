import { randomUUID } from "node:crypto";
import {
  downloadMediaBlob,
  getMediaContainer,
  isMediaKey,
  uploadMediaBlob,
} from "./blob-client.server.mjs";

function mediaBlob(key: string) {
  if (!isMediaKey(key)) throw new Error("Invalid private media key.");
  return getMediaContainer().getBlockBlobClient(key);
}

export async function writeAsset(bytes: Buffer, key = `${randomUUID()}.jpg`, deadline?: Date) {
  await uploadMediaBlob(mediaBlob(key), bytes, deadline);
  return key;
}

export async function readAsset(key: string, signal?: AbortSignal) {
  return downloadMediaBlob(mediaBlob(key), signal);
}

export async function removeAsset(key: string) {
  await mediaBlob(key).deleteIfExists({
    abortSignal: AbortSignal.timeout(20_000),
    deleteSnapshots: "include",
  });
}
