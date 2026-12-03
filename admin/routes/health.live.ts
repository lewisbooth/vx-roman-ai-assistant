export function loader() {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
