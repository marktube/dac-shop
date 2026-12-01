// StorageProvider interface (DESIGN.md §2.3).
// The framework only knows this interface, never a concrete backend.
// Default backend: an R2 bucket binding, served through /assets/* as a
// streaming proxy. A shop with its own file host plugs in an adapter
// that implements the same three methods.
// Note (v0.3 fix): there is no getUrl / presigned-URL method — R2
// bindings cannot create presigned URLs, so reads are streamed.

export interface StoredObject {
  body: ReadableStream;
  contentType: string;
  contentLength: number;
}

export interface StorageProvider {
  put(key: string, blob: Blob, contentType: string): Promise<void>;
  get(key: string): Promise<StoredObject>;
  delete(key: string): Promise<void>;
}
