// Worker entry point — M1 placeholder only.
// Routes (DESIGN.md §5) are mounted in M2 (web) and M4 (wechat-mp).
// Until then every request gets 501 so a half-built Worker can never
// be mistaken for a working shop.

export default {
  async fetch(): Promise<Response> {
    return new Response("M1 skeleton: no routes yet (see docs/M1-NOTES.md)", {
      status: 501,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
