import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serialize, deserialize } from 'node:v8';
import { parentPort } from 'node:worker_threads';
import { gzipSync, gunzipSync } from 'node:zlib';
import { buildShard, type FileShard } from './indexShard';

export interface IndexRequest {
  uri: string;
  path: string;
  source: string | Uint8Array;
  cacheDir?: string;
  previous?: string;
  wasDirty?: boolean;
  force?: boolean;
}

export interface IndexResult {
  digest: string;
  source: 'memory' | 'disk' | 'parsed';
  shard?: FileShard;
  cacheError?: string;
  elapsed: number;
}

function hash(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

// A save event usually follows a live edit. Keep at most one pending parse in
// the worker and only persist it when actual disk bytes match the same URI.
let recentEdit: { digest: string; shard: FileShard } | undefined;

// One replaceable entry per URI, not a new file per edit. Never persist dirty buffers.
export function processFile(request: IndexRequest): IndexResult {
  const start = performance.now();
  const { uri, path, source, cacheDir, previous, force } = request;
  const digest = hash(source);
  const unchanged = !force && previous === digest;
  if (unchanged && !request.wasDirty) {
    return { source: 'memory', digest, elapsed: performance.now() - start };
  }
  const file = cacheDir && typeof source !== 'string' ? join(cacheDir, hash(uri) + '.gz') : undefined;
  if (file && !force) {
    try {
      const bytes = readFileSync(file);
      if (bytes.subarray(0, 64).toString() === digest) {
        if (unchanged) { return { source: 'memory', digest, elapsed: performance.now() - start }; }
        const shard = deserialize(gunzipSync(bytes.subarray(64))) as FileShard;
        if (shard.model.uri === uri && shard.declarations instanceof Map && shard.occurrences instanceof Map) {
          return { source: 'disk', digest, shard, elapsed: performance.now() - start };
        }
      }
    } catch { /* A miss, truncated file or incompatible serialization is a cache miss. */ }
  }
  const reusable = !force && file && recentEdit?.digest === digest && recentEdit.shard.model.uri === uri
    ? recentEdit.shard : undefined;
  const shard = reusable ?? buildShard(uri, path, typeof source === 'string' ? source : new TextDecoder().decode(source));
  if (typeof source === 'string' && cacheDir) { recentEdit = { digest, shard }; }
  else if (recentEdit?.shard.model.uri === uri) { recentEdit = undefined; }
  let cacheError: string | undefined;
  if (file && cacheDir) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(cacheDir, { recursive: true });
      const payload = gzipSync(serialize(shard), { level: 1 });
      writeFileSync(temp, Buffer.concat([Buffer.from(digest), payload]), { mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      cacheError = String(error);
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
  }
  return { source: reusable ? 'memory' : 'parsed', digest, shard: unchanged ? undefined : shard,
    cacheError, elapsed: performance.now() - start };
}

parentPort?.on('message', ({ id, request }: { id: number; request: IndexRequest }) => {
  try {
    parentPort!.postMessage({ id, result: processFile(request) });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});
