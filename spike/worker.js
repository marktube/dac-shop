// M0 spike Worker — minimal health probe only. NOT the M1 shop Worker
// (src/index.ts stays the 501 placeholder until M2). Deployed via the
// Cloudflare REST API, see docs/m0-spike.md.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__health") {
      return Response.json({ ok: true, ts: Date.now() });
    }
    return Response.json({ error: "not implemented (M0 spike)" }, { status: 501 });
  },
};
