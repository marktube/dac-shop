// Regression tests for low findings 21-25, 44, 46 of the
// 2026-12-24 dac-shop security audit. Finding 45 (session recheck
// after body read) was already fixed by the medium batch
// (aa08764) and is covered by audit-medium-20261224.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { handleAdminRequest, type AdminEnv } from "../adapters/web/admin.ts";
import {
  ADMIN_COOKIE_NAME,
  FORM_CSRF_COOKIE_NAME,
  RateLimiter,
  clientIp,
  deriveCsrfToken,
  hashPassphrase,
  hashSessionToken,
} from "../adapters/web/auth.ts";
import { MemoryShopDb } from "../adapters/web/db.ts";
import type { R2UploadBucketLike } from "../adapters/web/assets.ts";

const NOW = Date.parse("2026-12-24T10:00:00+08:00");
const SALT = "test-salt-low-b";
const PASSPHRASE = "correct horse battery staple";
const ENV: AdminEnv = {
  passphraseHash: hashPassphrase(PASSPHRASE, SALT),
  passphraseSalt: SALT,
  version: "test",
};
const FORM_CSRF = "test-form-csrf-token-0123456789abcdef";

interface CallResult {
  status: number;
  text: string;
  json: Record<string, unknown> | null;
  headers: Headers;
}

async function call(
  db: MemoryShopDb,
  request: Request,
  env: AdminEnv = ENV,
  opts: { limiter?: RateLimiter; uploadLimiter?: RateLimiter } = {},
): Promise<CallResult> {
  const res = await handleAdminRequest(request, db, env, { now: () => NOW, ...opts });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML page.
  }
  return { status: res.status, text, json, headers: res.headers };
}

function formPost(
  path: string,
  fields: Record<string, string>,
  cookie?: string,
): Request {
  return new Request(`https://shop.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams(fields),
  });
}

async function loginOwner(
  db: MemoryShopDb,
): Promise<{ token: string; cookie: string; csrf: string }> {
  const res = await call(
    db,
    formPost(
      "/admin/login",
      { passphrase: PASSPHRASE, _csrf: FORM_CSRF },
      `${FORM_CSRF_COOKIE_NAME}=${FORM_CSRF}`,
    ),
  );
  assert.equal(res.status, 302, res.text);
  const m = new RegExp(`${ADMIN_COOKIE_NAME}=([^;]+)`).exec(res.headers.get("set-cookie") ?? "");
  assert.ok(m, "session cookie issued");
  const token = decodeURIComponent(m[1] as string);
  return {
    token,
    cookie: `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    csrf: deriveCsrfToken(token),
  };
}

// --- 21+23: logout CSRF -----------------------------------------------------

test("audit-low-b 21/23: GET logout does not revoke; POST needs session CSRF", async () => {
  const db = new MemoryShopDb();
  const { token, cookie, csrf } = await loginOwner(db);

  const get = await call(db, new Request("https://shop.test/admin/logout", { headers: { cookie } }));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal((await db.getSessionByHash(hashSessionToken(token)))?.revoked, 0);

  const noCsrf = await call(
    db,
    new Request("https://shop.test/admin/logout", { method: "POST", headers: { cookie } }),
  );
  assert.equal(noCsrf.status, 403);
  assert.equal((await db.getSessionByHash(hashSessionToken(token)))?.revoked, 0);

  // The nav form shape: POST with _csrf field.
  const out = await call(db, formPost("/admin/logout", { _csrf: csrf }, cookie));
  assert.equal(out.status, 302);
  assert.equal(out.headers.get("location"), "/admin/login");
  assert.equal((await db.getSessionByHash(hashSessionToken(token)))?.revoked, 1);
});

// --- 22: login/join double-submit CSRF --------------------------------------

test("audit-low-b 22: login GET issues matching cookie+field; POST requires the pair", async () => {
  const db = new MemoryShopDb();
  const page = await call(db, new Request("https://shop.test/admin/login"));
  assert.equal(page.status, 200);
  const setCookie = page.headers.get("set-cookie") ?? "";
  assert.match(setCookie, new RegExp(`^${FORM_CSRF_COOKIE_NAME}=`));
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  const issued = new RegExp(`${FORM_CSRF_COOKIE_NAME}=([^;]+)`).exec(setCookie)?.[1] ?? "";
  assert.ok(issued.length >= 32);
  assert.ok(page.text.includes(`name="_csrf" value="${decodeURIComponent(issued)}"`));

  // Cross-site shape: valid passphrase, no cookie/field pair.
  const bare = await call(db, formPost("/admin/login", { passphrase: PASSPHRASE }));
  assert.equal(bare.status, 403);
  assert.doesNotMatch(bare.headers.get("set-cookie") ?? "", new RegExp(ADMIN_COOKIE_NAME));

  const mismatched = await call(
    db,
    formPost(
      "/admin/login",
      { passphrase: PASSPHRASE, _csrf: FORM_CSRF },
      `${FORM_CSRF_COOKIE_NAME}=some-other-token-0123456789abcdef`,
    ),
  );
  assert.equal(mismatched.status, 403);

  // The issued pair works.
  const ok = await call(
    db,
    formPost(
      "/admin/login",
      { passphrase: PASSPHRASE, _csrf: decodeURIComponent(issued) },
      `${FORM_CSRF_COOKIE_NAME}=${issued}`,
    ),
  );
  assert.equal(ok.status, 302);
});

test("audit-low-b 22: staff join POST requires the double-submit pair", async () => {
  const db = new MemoryShopDb();
  const owner = await loginOwner(db);
  const issued = await call(
    db,
    new Request("https://shop.test/api/admin/staff-codes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: owner.cookie,
        "x-csrf-token": owner.csrf,
      },
      body: "{}",
    }),
  );
  assert.equal(issued.status, 200, issued.text);
  const code = String(issued.json?.code);

  const page = await call(db, new Request("https://shop.test/staff/join"));
  assert.match(page.headers.get("set-cookie") ?? "", new RegExp(`^${FORM_CSRF_COOKIE_NAME}=`));
  assert.match(page.text, /name="_csrf" value="[^"]{32,}"/);

  // A code holder's cross-site form (no pair) cannot downgrade a session.
  const bare = await call(db, formPost("/staff/join", { code }, owner.cookie));
  assert.equal(bare.status, 403);
  assert.doesNotMatch(bare.headers.get("set-cookie") ?? "", new RegExp(ADMIN_COOKIE_NAME));

  const ok = await call(
    db,
    formPost("/staff/join", { code, _csrf: FORM_CSRF }, `${FORM_CSRF_COOKIE_NAME}=${FORM_CSRF}`),
  );
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "/staff");
});

// --- 25: no-store + frame protection ----------------------------------------

test("audit-low-b 25: admin HTML and API JSON carry no-store and frame denial", async () => {
  const db = new MemoryShopDb();
  const { cookie } = await loginOwner(db);
  for (const req of [
    new Request("https://shop.test/admin", { headers: { cookie } }),
    new Request("https://shop.test/api/admin/orders", { headers: { cookie } }),
    new Request("https://shop.test/admin/login"),
  ]) {
    const res = await call(db, req);
    assert.equal(res.headers.get("cache-control"), "no-store", req.url);
    assert.equal(res.headers.get("x-frame-options"), "DENY", req.url);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  }
});

// --- 24: upload quota --------------------------------------------------------

class MemoryBucket implements R2UploadBucketLike {
  objects = new Map<string, ArrayBuffer>();
  async put(key: string, value: ArrayBuffer): Promise<unknown> {
    this.objects.set(key, value);
    return {};
  }
}

function uploadReq(
  path: string,
  file: File,
  s: { cookie: string; csrf: string },
): Request {
  const fd = new FormData();
  fd.append("file", file);
  return new Request(`https://shop.test${path}`, {
    method: "POST",
    headers: { cookie: s.cookie, "x-csrf-token": s.csrf },
    body: fd,
  });
}

test("audit-low-b 24: 30 uploads/hour per session across image+HTML, then 429", async () => {
  const db = new MemoryShopDb();
  const bucket = new MemoryBucket();
  const env = { ...ENV, assets: bucket };
  const uploadLimiter = new RateLimiter(30, 60 * 60 * 1000);
  const owner = await loginOwner(db);
  for (let i = 0; i < 30; i += 1) {
    const req =
      i % 2 === 0
        ? uploadReq(
            "/api/admin/upload-image",
            new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }),
            owner,
          )
        : uploadReq(
            "/api/admin/upload-html",
            new File(["<html></html>"], "a.html", { type: "text/html" }),
            owner,
          );
    const res = await call(db, req, env, { uploadLimiter });
    assert.equal(res.status, 200, `upload ${i}: ${res.text}`);
  }
  const over = await call(
    db,
    uploadReq(
      "/api/admin/upload-image",
      new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
      owner,
    ),
    env,
    { uploadLimiter },
  );
  assert.equal(over.status, 429);
  assert.equal(over.json?.error, "UPLOAD_RATE_LIMITED");
  assert.equal(bucket.objects.size, 30);

  // A different session has its own quota.
  const other = await loginOwner(db);
  const ok = await call(
    db,
    uploadReq(
      "/api/admin/upload-image",
      new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
      other,
    ),
    env,
    { uploadLimiter },
  );
  assert.equal(ok.status, 200, ok.text);
});

// --- 44: bounded body reads --------------------------------------------------

test("audit-low-b 44: oversized JSON / form / multipart bodies are capped early", async () => {
  const db = new MemoryShopDb();
  const bucket = new MemoryBucket();
  const env = { ...ENV, assets: bucket };
  const owner = await loginOwner(db);
  const auth = { cookie: owner.cookie, "x-csrf-token": owner.csrf };

  // Declared Content-Length over the 1 MB JSON cap.
  const bigJson = await call(
    db,
    new Request("https://shop.test/api/admin/settings", {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ pad: "x".repeat(1_100_000) }),
    }),
    env,
  );
  assert.equal(bigJson.status, 400);
  assert.match(String(bigJson.json?.message), /too large/);

  // Streaming body with no Content-Length: aborted at the cap.
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"pad":"'));
      else if (pulls === 2) controller.enqueue(new Uint8Array(1_100_000).fill(120));
      else {
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
      }
    },
  });
  const streamed = await call(
    db,
    new Request("https://shop.test/api/admin/settings", {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: stream,
      // Node fetch requires duplex for stream bodies.
      duplex: "half",
    } as RequestInit),
    env,
  );
  assert.equal(streamed.status, 400);
  assert.match(String(streamed.json?.message), /too large/);

  // Login form over the 16 KB form cap.
  const bigForm = await call(
    db,
    formPost(
      "/admin/login",
      { passphrase: "x".repeat(20_000), _csrf: FORM_CSRF },
      `${FORM_CSRF_COOKIE_NAME}=${FORM_CSRF}`,
    ),
    env,
  );
  assert.equal(bigForm.status, 400);

  // Multipart upload over 5 MB + overhead never reaches R2.
  const bigUpload = await call(
    db,
    uploadReq(
      "/api/admin/upload-image",
      new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" }),
      owner,
    ),
    env,
    { uploadLimiter: new RateLimiter(30, 60 * 60 * 1000) },
  );
  assert.equal(bigUpload.status, 400);
  assert.equal(bucket.objects.size, 0);
});

// --- 46: clientIp trusts only CF-Connecting-IP -------------------------------

test("audit-low-b 46: x-forwarded-for is ignored for rate limiting", async () => {
  const withXff = new Request("https://shop.test/", {
    headers: { "x-forwarded-for": "1.2.3.4" },
  });
  assert.equal(clientIp(withXff), "unknown");
  const withCf = new Request("https://shop.test/", {
    headers: { "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "1.2.3.4" },
  });
  assert.equal(clientIp(withCf), "5.6.7.8");

  // Varying x-forwarded-for no longer fragments the login bucket:
  // five failures block the sixth attempt even with the passphrase.
  const db = new MemoryShopDb();
  const limiter = new RateLimiter();
  for (let i = 0; i < 5; i += 1) {
    const req = formPost(
      "/admin/login",
      { passphrase: "wrong", _csrf: FORM_CSRF },
      `${FORM_CSRF_COOKIE_NAME}=${FORM_CSRF}`,
    );
    req.headers.set("x-forwarded-for", `10.0.0.${i}`);
    const res = await call(db, req, ENV, { limiter });
    assert.equal(res.status, 401);
  }
  const blocked = await call(
    db,
    formPost(
      "/admin/login",
      { passphrase: PASSPHRASE, _csrf: FORM_CSRF },
      `${FORM_CSRF_COOKIE_NAME}=${FORM_CSRF}`,
    ),
    ENV,
    { limiter },
  );
  assert.equal(blocked.status, 429);
});
