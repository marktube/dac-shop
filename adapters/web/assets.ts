// Product images via the R2 binding, streamed through /assets/*
// (DESIGN.md §2.3). No presigned URLs — R2 bindings cannot create them —
// so the Worker streams the object body with a long immutable
// Cache-Control. Keys are content-hashed at upload time, so immutable
// caching is safe. Only keys under the `images/` prefix are served;
// everything else (path traversal, other prefixes, unknown extensions)
// is a 404. Pure functions over a structural R2 surface, so this file
// needs no Cloudflare types and stays testable under Node.

/** Minimal R2 object surface (env.ASSETS satisfies it). */
export interface R2ObjectLike {
  body: ReadableStream;
  httpMetadata?: { contentType?: string };
  size: number;
}

/** Minimal R2 bucket surface (env.ASSETS satisfies it). */
export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
}

/** Upload surface of the same bucket (M8: /admin product-image upload).
 *  The real R2Bucket.put accepts an ArrayBuffer value and an options
 *  object with httpMetadata, so it satisfies this shape structurally. */
export interface R2UploadBucketLike {
  put(
    key: string,
    value: ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
}

/** Admin product-image uploads: at most 5 MB, PNG / JPEG / WebP only. */
export const IMAGE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/** Admin announcement HTML uploads (0008): at most 5 MB, .html only.
 *  A standalone brand-story page with inline SVG/base64 images runs
 *  ~770 KB, so the image cap is plenty. */
export const HTML_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/** MIME type -> file extension for accepted uploads. */
export const UPLOADABLE_IMAGE_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** Strips a client-supplied filename down to a safe storage stem:
 *  basename only, [A-Za-z0-9._-] only, collapsed separators, at most
 *  100 chars, never empty (fallback when nothing survives). The
 *  extension is NOT taken from the filename — it comes from the MIME
 *  type (images) or is fixed (announcement HTML). */
export function sanitizeImageFilename(name: string, fallback = "image"): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.[A-Za-z0-9]+$/, "");
  const clean = stem
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 100);
  return clean === "" ? fallback : clean;
}

/** 12 lowercase hex chars (6 random bytes) — the random part of an
 *  uploaded image key. */
export function randomHex12(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Storage key for an uploaded product image:
 *  `images/<12-hex>-<sanitized-stem>.<ext-from-mime>`. */
export function imageUploadKey(filename: string, extension: string, randomHex: string): string {
  return `images/${randomHex}-${sanitizeImageFilename(filename)}.${extension}`;
}

/** Storage key for an uploaded announcement HTML page (0008):
 *  `announcements/<12-hex>-<sanitized-stem>.html`. Served only via
 *  /news/:slug (never /assets/*, which is images/ only), verbatim
 *  under a sandbox CSP. */
export function htmlUploadKey(filename: string, randomHex: string): string {
  return `announcements/${randomHex}-${sanitizeImageFilename(filename, "page")}.html`;
}

const ASSET_KEY_RE = /^images\/[A-Za-z0-9][A-Za-z0-9._-]*\.(webp|png|jpg|jpeg)$/;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

/** Validates an /assets/* path into a servable key; null when it must 404. */
export function assetKeyFromPath(path: string): string | null {
  const key = path.replace(/^\/assets\//, "");
  if (key.includes("..")) return null;
  if (!ASSET_KEY_RE.test(key)) return null;
  return key;
}

/** GET /assets/* — stream one R2 object, or 404. */
export async function handleAssetRequest(
  request: Request,
  assets: R2BucketLike | undefined,
): Promise<Response> {
  if (!assets) return new Response("Not found", { status: 404 });
  const url = new URL(request.url);
  const key = assetKeyFromPath(url.pathname);
  if (!key) return new Response("Not found", { status: 404 });
  const object = await assets.get(key);
  if (!object) return new Response("Not found", { status: 404 });
  const ext = key.split(".").pop() ?? "";
  const contentType =
    object.httpMetadata?.contentType ?? CONTENT_TYPES[ext] ?? "application/octet-stream";
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-length": String(object.size),
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}
