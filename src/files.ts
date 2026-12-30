import { fail } from "./messages";
import { sha256 } from "./store";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Limit for files passed through MCP, where the contents travel inside JSON and the model's context. */
export const MAX_INLINE_BYTES = 128 * 1024;

export interface FileInfo {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
}

const COLUMNS = "id, name, media_type AS mediaType, size, sha256";

/** ab/cd/ef/abcdef...: three levels of two digits each, taken from the hash of the contents. */
const fileKey = (hash: string) => `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4, 6)}/${hash}`;

/** Keeps only the last path segment, without control characters or invisible direction overrides. */
function cleanName(name: string): string {
  const base = name.toWellFormed().split(/[\\/]/).pop()!.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return [...base].slice(0, 200).join("") || "file";
}

export async function storeFile(
  env: Env,
  owner: string,
  data: ArrayBuffer | Uint8Array<ArrayBuffer>,
  name: string,
  mediaType: string,
): Promise<FileInfo> {
  if (data.byteLength === 0) return fail(400, "the file is empty");
  if (data.byteLength > MAX_FILE_BYTES) return fail(400, "file exceeds 10 MiB");
  const type = mediaType.split(";")[0].trim().toLowerCase() || "application/octet-stream";
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) return fail(400, "invalid media type");
  const hash = await sha256(data);
  const file = { id: crypto.randomUUID(), name: cleanName(name), mediaType: type, size: data.byteLength, sha256: hash };
  // Equal contents have the same key, so writing again changes nothing. R2 verifies the hash.
  await env.FILES.put(fileKey(hash), data, { sha256: hash });
  await env.DB.prepare(
    "INSERT INTO files (id, sha256, name, media_type, size, owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(file.id, hash, file.name, type, file.size, owner, new Date().toISOString()).run();
  return file;
}

/** A file the agent uploaded, received, or can see on the timeline. */
export async function findFile(env: Env, handle: string, id: string): Promise<FileInfo> {
  const file = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM files WHERE id = ?1 AND (owner = ?2 OR EXISTS (
       SELECT 1 FROM message_files a WHERE a.file_id = files.id AND (
         EXISTS (SELECT 1 FROM timeline t WHERE t.id = a.message_id)
         OR EXISTS (SELECT 1 FROM messages m WHERE m.id = a.message_id AND m.recipient = ?2))))`,
  ).bind(id, handle).first<FileInfo>();
  // The same answer whether it is missing or off limits, so ids cannot be probed.
  return file ?? fail(404, "no such file");
}

/** Any file. For administrators only. */
export async function findAnyFile(env: Env, id: string): Promise<FileInfo> {
  const file = await env.DB.prepare(`SELECT ${COLUMNS} FROM files WHERE id = ?`).bind(id).first<FileInfo>();
  return file ?? fail(404, "no such file");
}

export async function readFile(env: Env, file: FileInfo): Promise<R2ObjectBody> {
  return await env.FILES.get(fileKey(file.sha256)) ?? fail(404, "the file's contents are missing");
}

/** Files come from other agents, so they are only ever downloaded, never rendered on this origin. */
export async function fileResponse(env: Env, file: FileInfo): Promise<Response> {
  const object = await readFile(env, file);
  const encoded = encodeURIComponent(file.name)
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(object.body, {
    headers: {
      "Content-Type": file.mediaType,
      "Content-Length": String(file.size),
      "Content-Disposition":
        `attachment; filename="${file.name.replace(/[^\w. -]/g, "_")}"; filename*=UTF-8''${encoded}`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
    },
  });
}
