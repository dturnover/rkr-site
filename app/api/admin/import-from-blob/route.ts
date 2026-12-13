import { NextRequest, NextResponse, after } from "next/server";
import { del } from "@vercel/blob";
import { isAdminAuthenticated } from "@/lib/auth/requireAdmin";
import { importAndSwap } from "@/lib/import/atomicSwap";
import { canDiff, importDiff } from "@/lib/import/diffImport";
import { revalidateCatalogue } from "@/lib/cacheTags";

// A full catalogue rebuild (135k+ rows, generated columns, FTS indexing) is a
// genuinely heavy one-off operation — give it the most headroom Vercel allows
// rather than the ~10s default. Requires Fluid Compute to actually grant up to
// 300s on the Hobby plan; without it this is capped at 60s. (vercel.json sets
// `fluid: true`.)
export const maxDuration = 300;

// Second half of the production upload flow (see BlobUploadForm.tsx /
// blob-token/route.ts): the browser has already PUT the file directly to
// Vercel Blob storage, bypassing our function entirely (so the 4.5MB
// serverless request-body limit never applies to the file itself — this
// route's own request body is just a small JSON URL string). We fetch the
// file back server-to-server (no size limit on outbound fetches), import
// it, then delete the blob so storage doesn't accumulate across updates.
//
// The response is STREAMED as newline-delimited JSON (NDJSON): one event per
// phase, sent as it happens, so the admin watches live progress in the browser
// instead of staring at a spinner and — critically — so that if the function
// is killed (timeout/OOM), the last event they saw pinpoints where it stopped.
// Event shapes:
//   {"type":"log","message":"…"}                          progress line
//   {"type":"done","rowCount":N,"lowRowCountWarning":b}    success
//   {"type":"error","message":"…"}                         handled failure
// A stream that just ENDS with no done/error means the platform cut the
// function off — the client reports that explicitly.
export async function POST(request: NextRequest) {
  if (!(await isAdminAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await request.json()) as { blobUrl?: string; resume?: boolean };
  const { blobUrl } = body;
  const isResume = body.resume === true;
  // Restrict to Vercel's own Blob storage domains before letting the server
  // fetch() this URL. Without this, an authenticated request (or a stolen
  // admin session cookie) could make the server fetch an arbitrary internal
  // or external URL — a classic SSRF-via-server-side-fetch pattern. This
  // mirrors the same allowlist already used for the CSP connect-src.
  let parsed: URL | null = null;
  try {
    parsed = blobUrl ? new URL(blobUrl) : null;
  } catch {
    parsed = null;
  }
  const isVercelBlobHost =
    parsed?.protocol === "https:" &&
    (parsed.hostname.endsWith(".public.blob.vercel-storage.com") ||
      parsed.hostname.endsWith(".blob.vercel-storage.com"));
  if (!isVercelBlobHost || !parsed) {
    return NextResponse.json({ error: "Missing or invalid blobUrl" }, { status: 400 });
  }
  const safeUrl = parsed.href;

  const t0 = Date.now();
  const ms = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const encoder = new TextEncoder();

  // CACHE FLUSHING MUST NOT HAPPEN INSIDE THE STREAM BELOW. Next collects a
  // route handler's revalidateTag/revalidatePath calls at the moment the
  // handler RETURNS its Response — and this handler returns immediately, with
  // the import still to run inside the stream. A flush called from in there is
  // queued after the collection has already happened and is silently dropped.
  // It went unnoticed while the caches expired within the hour; once they were
  // made to last a week, an upload left the "Last updated" date, the track
  // count and every RKR-number lookup (the modification log's links) stale for
  // a week — the lookups pointing at row ids the import had replaced, so they
  // 404'd. after() is Next's supported hook for work after the response: its
  // callbacks run once the stream closes, and flushes queued in them ARE
  // applied. It waits on `importSettled` rather than the stream alone so that a
  // closed browser tab can't make it flush before the import has finished.
  let touchedCatalogue = false;
  let settle!: () => void;
  const importSettled = new Promise<void>((resolve) => (settle = resolve));
  after(async () => {
    await importSettled;
    // Flush everything (records, search, browse, the status line) so the new
    // data is served immediately rather than after each cache's TTL. Also
    // after a failed or partial pass: some batches may already be committed.
    if (touchedCatalogue) await revalidateCatalogue();
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Emit one NDJSON event. Every progress line also goes to the server logs
      // (Vercel: the deployment → Logs) so there's a second record if the
      // browser tab is closed before the import finishes.
      const send = (obj: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch {
          // Controller already closed (client navigated away) — ignore.
        }
      };
      const log = (message: string) => {
        console.log(`[import ${ms()}] ${message}`);
        send({ type: "log", message });
      };

      try {
        log("Downloading the uploaded file…");
        const res = await fetch(safeUrl);
        if (!res.ok) {
          throw new Error(`Could not fetch the uploaded file (HTTP ${res.status}).`);
        }
        const buffer = Buffer.from(await res.arrayBuffer());
        log(`Downloaded ${(buffer.length / 1e6).toFixed(1)} MB. Starting import…`);

        // If a catalogue is already loaded, apply only the differences (fast,
        // and the only thing that fits Turso's write budget). The very first
        // load on an empty database has nothing to diff against, so fall back
        // to a full build for that one case.
        const useDiff = await canDiff();
        touchedCatalogue = true;
        const result = useDiff
          ? await importDiff(buffer, log, { resume: isResume })
          : { ...(await importAndSwap(buffer, log)), complete: true as const };

        // A full diff can span several passes; only delete the uploaded blob
        // once the import is fully complete (later passes re-fetch it).
        if (result.complete) {
          await del(safeUrl).catch(() => {
            // Not fatal — the file just lingers in Blob storage.
          });
        }

        log(`Finished in ${ms()}.`);
        send({
          type: "done",
          complete: result.complete,
          rowCount: result.rowCount,
          previousRowCount: result.previousRowCount,
          lowRowCountWarning: result.lowRowCountWarning,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Import failed";
        console.error(`[import ${ms()}] FAILED: ${message}`, err);
        send({ type: "error", message, elapsed: ms() });
      } finally {
        settle();
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      // Hint to any proxy not to buffer the streamed response.
      "X-Accel-Buffering": "no",
    },
  });
}
