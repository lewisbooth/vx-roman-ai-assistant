import { isReady } from "../health.server";

export async function loader() {
  return new Response(null, { status: await isReady() ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
