import { supabase } from "./supabase";

// Resumable uploads for big files, over Supabase Storage's TUS endpoint
// (https://supabase.com/docs/guides/storage/uploads/resumable-uploads).
// The file goes up in 6 MB pieces, which is the size Supabase requires. If the
// connection drops, the next try asks the server how many bytes it already has
// (HEAD) and carries on from there instead of starting over.

const URL = process.env.EXPO_PUBLIC_SUPABASE_URL as string;
const KEY = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY as string;

/** Files at or under this size use the ordinary one-request upload. */
export const RESUMABLE_THRESHOLD = 6 * 1024 * 1024;
const CHUNK = 6 * 1024 * 1024;
const MAX_ATTEMPTS = 8;

const b64 = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Not signed in");
  return { Authorization: `Bearer ${token}`, apikey: KEY, "Tus-Resumable": "1.0.0" };
}

/** Uploads `payload` to `bucket/path`. Throws if it still fails after the retries. */
export async function uploadResumable(
  bucket: string,
  path: string,
  payload: ArrayBuffer,
  contentType: string,
  onProgress?: (sentBytes: number, totalBytes: number) => void
): Promise<void> {
  const total = payload.byteLength;

  const created = await fetch(`${URL}/storage/v1/upload/resumable`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "Upload-Length": String(total),
      "Upload-Metadata": [
        `bucketName ${b64(bucket)}`,
        `objectName ${b64(path)}`,
        `contentType ${b64(contentType)}`,
        `cacheControl ${b64("3600")}`,
      ].join(","),
      "x-upsert": "false",
    },
  });
  if (!created.ok) throw new Error(`Upload could not start (${created.status})`);
  const location = created.headers.get("Location");
  if (!location) throw new Error("Upload could not start");

  let offset = 0;
  let failures = 0;
  while (offset < total) {
    const end = Math.min(offset + CHUNK, total);
    try {
      const response = await fetch(location, {
        method: "PATCH",
        headers: {
          ...(await authHeaders()),
          "Content-Type": "application/offset+octet-stream",
          "Upload-Offset": String(offset),
        },
        body: payload.slice(offset, end),
      });
      if (!response.ok) throw new Error(`piece rejected (${response.status})`);
      const next = Number(response.headers.get("Upload-Offset"));
      offset = Number.isFinite(next) && next > offset ? next : end;
      failures = 0;
      onProgress?.(offset, total);
    } catch (caught) {
      failures += 1;
      if (failures >= MAX_ATTEMPTS) throw caught instanceof Error ? caught : new Error("Upload failed");
      await sleep(Math.min(1000 * 2 ** failures, 15000));
      // Ask the server where it stands, then continue from there.
      try {
        const head = await fetch(location, { method: "HEAD", headers: await authHeaders() });
        const have = Number(head.headers.get("Upload-Offset"));
        if (head.ok && Number.isFinite(have) && have >= 0 && have <= total) offset = have;
      } catch {
        // Still offline: the loop waits and tries again.
      }
    }
  }
}
