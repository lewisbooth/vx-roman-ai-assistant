// Small PDFs exercise the normal guide validation and attachment path offline.
function makePdf(lines) {
  const text = lines.map((line, index) => {
    const safeLine = line.replace(/[\\()]/g, value => "\\" + value);
    return (index ? "0 -22 Td " : "") + "(" + safeLine + ") Tj";
  }).join("\n");
  const stream = "BT /F1 12 Tf 50 760 Td\n" + text + "\nET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + Buffer.byteLength(stream) + " >>\nstream\n" + stream + "\nendstream",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(body);
    body += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
    return offset;
  });
  const xref = Buffer.byteLength(body);
  body += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) body += String(offset).padStart(10, "0") + " 00000 n \n";
  body += "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(body);
}

export function installSyntheticGuideTransport(guideTextByUrl) {
  const responses = new Map();
  const origins = new Set();
  for (const [url, lines] of Object.entries(guideTextByUrl)) {
    const parsed = new URL(url);
    origins.add(parsed.origin);
    responses.set(parsed.href, makePdf(lines));
  }
  const original = globalThis.fetch;
  globalThis.fetch = (resource, options) => {
    const url = new URL(typeof resource === "string" || resource instanceof URL ? resource : resource.url);
    if (!origins.has(url.origin)) return original(resource, options);
    (options?.signal ?? resource?.signal)?.throwIfAborted();
    const body = responses.get(url.href);
    if (!body) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(new Response(body, { headers: {
      "content-type": "application/pdf", "content-length": String(body.length),
    } }));
  };
  return () => { globalThis.fetch = original; };
}
