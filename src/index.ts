// Worker entry point — M2 web ordering site (DESIGN.md §5).
// Wires the web handlers to the live D1 binding. Only the M2 routes are
// mounted here; /admin, /wechat, /a/, /b/, /history and /assets return 404
// until their milestones land (M3/M4/M6/M8).
// Env note: there are no @cloudflare/workers-types in this repo (M1),
// so env.DB is cast to the small structural D1Like interface the data
// layer defines — the binding itself is declared in wrangler.toml.

import { handleWebRequest } from "../adapters/web/handlers.ts";
import { D1ShopDb, type D1Like } from "../adapters/web/db.ts";

interface ShopEnv {
  DB: unknown;
}

export default {
  async fetch(request: Request, env: ShopEnv): Promise<Response> {
    const db = new D1ShopDb(env.DB as D1Like);
    return handleWebRequest(request, db);
  },
};
