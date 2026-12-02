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
