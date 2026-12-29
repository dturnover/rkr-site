import { getClient } from "@/lib/db/client";
import { PAGE_SIZE } from "@/lib/queries/shared";
import { computeRecordKey, movedKeyFor } from "@/lib/recordKey";
import { getNumbersForRecordIds } from "@/lib/recordNumbers";
import { ensureOverlayTables } from "./overlay";

// Reading the modification log, and the compiler's review pass over it. The
// entries themselves are written by lib/editor/overlay.ts, in the same
// transaction as the change they describe.

export interface LogEntry {
  id: number;
  action: string;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  editor_name: string | null;
  created_at: string;
  /** The compiler's note back to the editor about this change, if any. */
  note: string | null;
  note_by: string | null;
  note_at: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
}

const LOG_COLUMNS =
  "id, action, field, old_value, new_value, editor_name, created_at, note, note_by, note_at, reviewed_at, reviewed_by";

/** The change history for one record (newest first), for the per-record log. */
export async function getRecordLog(recordKey: string, limit = 50): Promise<LogEntry[]> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute({
    sql: `SELECT ${LOG_COLUMNS}
          FROM modification_log WHERE record_key = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    args: [recordKey, limit],
  });
  return res.rows as unknown as LogEntry[];
}

export interface GlobalLogEntry extends LogEntry {
  /** The record's id as it was when the change was made. Kept only as a
   * fallback: see live_record_id. */
  record_id: number | null;
  /** Where the record lives NOW. Ids don't survive editing — a full rebuild
   * renumbers the whole catalogue, and the diff importer replaces a changed
   * record with a fresh id — so the id stored alongside the log entry goes
   * stale precisely for the records that have been worked on. Resolved
   * through record_key, which is content-derived and does survive. */
  live_record_id: number | null;
  /** The record's permanent catalogue number (lib/recordNumbers.ts), for
   * showing instead of the row id. Null where the record has no number yet —
   * the caller falls back to the id rather than showing nothing. */
  live_record_number: number | null;
  /** "Artist – Title" as the record reads now, so the log says which record
   * was changed or added without opening it. Null once it's gone. */
  live_record_label: string | null;
}

/** Which slice of the log to show. The compiler works through it in review
 * passes, so "what haven't I checked yet" is the view that matters most. */
export type LogFilter = "all" | "unreviewed" | "reviewed" | "noted";

const LOG_FILTER_SQL: Record<LogFilter, string> = {
  all: "",
  unreviewed: "WHERE reviewed_at IS NULL",
  reviewed: "WHERE reviewed_at IS NOT NULL",
  noted: "WHERE note IS NOT NULL AND note <> ''",
};

export function parseLogFilter(value: string | undefined): LogFilter {
  return value === "unreviewed" || value === "reviewed" || value === "noted" ? value : "all";
}

/** The global modification log (newest first), paginated. Defaults to the
 * site-wide PAGE_SIZE so the shared Pagination component (which derives the
 * page count from that same constant) stays in agreement. */
export async function getGlobalLog(
  page: number,
  filter: LogFilter = "all",
  pageSize = PAGE_SIZE
): Promise<{ entries: GlobalLogEntry[]; total: number; unreviewed: number }> {
  await ensureOverlayTables();
  const client = await getClient();
  const where = LOG_FILTER_SQL[filter];

  const [totalRes, unreviewedRes] = await Promise.all([
    client.execute(`SELECT COUNT(*) AS c FROM modification_log ${where}`),
    client.execute(`SELECT COUNT(*) AS c FROM modification_log WHERE reviewed_at IS NULL`),
  ]);

  const res = await client.execute({
    sql: `SELECT ${LOG_COLUMNS}, record_id, record_key
          FROM modification_log ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    args: [pageSize, (page - 1) * pageSize],
  });
  const rows = res.rows as unknown as (GlobalLogEntry & { record_key: string | null })[];
  const live = await resolveLiveRecordIds(rows);
  const liveIds = [...new Set(live.filter((n): n is number => n != null))];
  const [numbers, labels] = await Promise.all([getNumbersForRecordIds(liveIds), labelsFor(liveIds)]);
  const entries = rows.map((r, i) => ({
    ...r,
    live_record_id: live[i],
    live_record_number: live[i] == null ? null : (numbers.get(live[i]) ?? null),
    live_record_label: live[i] == null ? null : (labels.get(live[i]) ?? null),
  }));

  return {
    entries,
    total: Number(totalRes.rows[0]?.c ?? 0),
    unreviewed: Number(unreviewedRes.rows[0]?.c ?? 0),
  };
}

async function labelsFor(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const res = await (await getClient()).execute({
    sql: `SELECT id, artist, title FROM records WHERE id IN (${ids.map(() => "?").join(", ")})`,
    args: ids,
  });
  return new Map(
    res.rows.map((r) => [Number(r.id), [r.artist, r.title].filter(Boolean).join(" – ")] as const)
  );
}

/** Finds where each log entry's record lives now, for one page of entries.
 *
 * Two lookups, because neither alone is sufficient. The record_key column on
 * `records` is the reliable one, but it's only filled in by an import, so it's
 * empty on a catalogue loaded before it existed. The record_id stored on the
 * log entry covers that gap — but it's stale whenever the record has been
 * edited since, so it can't be trusted blind: the candidate row is read back
 * and its key recomputed, and it only counts if it still identifies the same
 * record. Anything that fails both is genuinely unreachable (deleted, or
 * renamed in a way that changed its key) and resolves to null rather than to a
 * confidently wrong link. */
async function resolveLiveRecordIds(
  rows: {
    record_key: string | null;
    record_id: number | null;
    field?: string | null;
    new_value?: string | null;
  }[]
): Promise<(number | null)[]> {
  const client = await getClient();
  const out: (number | null)[] = rows.map(() => null);

  const keys = [...new Set(rows.map((r) => r.record_key).filter((k): k is string => !!k))];
  const byKey = new Map<string, number>();
  if (keys.length > 0) {
    try {
      const res = await client.execute({
        sql: `SELECT id, record_key FROM records WHERE record_key IN (${keys.map(() => "?").join(", ")})`,
        args: keys,
      });
      for (const r of res.rows) {
        const rr = r as unknown as { id: number; record_key: string };
        if (!byKey.has(rr.record_key)) byKey.set(rr.record_key, Number(rr.id));
      }
    } catch {
      // The column is missing — a catalogue restored from a generation built
      // before it existed, until the next cold start migrates it back in.
      // The verified-id pass below still resolves most entries, so the log
      // stays usable rather than erroring out.
    }
  }

  const unresolved: number[] = [];
  rows.forEach((r, i) => {
    const hit = r.record_key ? byKey.get(r.record_key) : undefined;
    if (hit != null) out[i] = hit;
    else if (r.record_id != null) unresolved.push(i);
  });

  if (unresolved.length > 0) {
    const ids = [...new Set(unresolved.map((i) => rows[i].record_id as number))];
    const res = await client.execute({
      sql: `SELECT id, record_key, matrix_number, label_number, artist, title
            FROM records WHERE id IN (${ids.map(() => "?").join(", ")})`,
      args: ids,
    });
    const keyById = new Map<number, string>();
    for (const r of res.rows) {
      const rr = r as unknown as {
        id: number;
        record_key: string | null;
        matrix_number: string | null;
        label_number: string | null;
        artist: string | null;
        title: string | null;
      };
      keyById.set(Number(rr.id), rr.record_key || computeRecordKey(rr));
    }
    for (const i of unresolved) {
      const id = rows[i].record_id as number;
      // Only accept the stored id if the row still there is the same record.
      if (keyById.get(id) === rows[i].record_key) out[i] = id;
    }
  }

  // Third pass: the record's KEY moved, because the change being logged is what
  // moved it. See movedKeyFor — the new key is rebuilt from the recorded
  // old -> new value, not guessed. Without this, correcting a matrix number
  // permanently orphans that record's whole history the moment the compiler
  // makes the same correction in his spreadsheet.
  const moved = new Map<string, string>(); // old key -> candidate new key
  rows.forEach((r, i) => {
    if (out[i] != null || !r.record_key || moved.has(r.record_key)) return;
    const candidate = movedKeyFor(r.record_key, r.field, r.new_value);
    if (candidate && candidate !== r.record_key) moved.set(r.record_key, candidate);
  });

  if (moved.size > 0) {
    const candidates = [...new Set(moved.values())];
    try {
      const res = await client.execute({
        sql: `SELECT id, record_key FROM records
               WHERE record_key IN (${candidates.map(() => "?").join(", ")})`,
        args: candidates,
      });
      // Count per key, because only an unambiguous landing counts. Two records
      // answering to the reconstructed key means the catalogue cannot say which
      // one the history belongs to, and a confidently wrong link is worse than
      // the dash it replaces.
      const hits = new Map<string, number[]>();
      for (const r of res.rows) {
        const rr = r as unknown as { id: number; record_key: string };
        const list = hits.get(rr.record_key);
        if (list) list.push(Number(rr.id));
        else hits.set(rr.record_key, [Number(rr.id)]);
      }
      const resolvedByOldKey = new Map<string, number>();
      for (const [oldKey, newKey] of moved) {
        const ids = hits.get(newKey);
        if (ids && ids.length === 1) resolvedByOldKey.set(oldKey, ids[0]);
      }
      // Applied to EVERY unresolved entry sharing that old key, not just the one
      // that named the move: once the record is found, its earlier history — the
      // edits made before the key moved — is reachable again too.
      rows.forEach((r, i) => {
        if (out[i] != null || !r.record_key) return;
        const hit = resolvedByOldKey.get(r.record_key);
        if (hit != null) out[i] = hit;
      });
    } catch {
      // No record_key column (a restored older generation). The two passes
      // above already ran; leave the rest as dashes rather than erroring.
    }
  }

  return out;
}

/** Ticks (or un-ticks) a log entry as reviewed by the compiler. */
export async function setLogReviewed(
  logId: number,
  reviewed: boolean,
  reviewerName: string
): Promise<void> {
  await ensureOverlayTables();
  const client = await getClient();
  await client.execute({
    sql: `UPDATE modification_log SET reviewed_at = ?, reviewed_by = ? WHERE id = ?`,
    args: reviewed ? [new Date().toISOString(), reviewerName, logId] : [null, null, logId],
  });
}

/** Leaves (or clears) a note on a log entry. The editor who made the change
 * sees it on the record's own page, so a query doesn't need an email. */
export async function setLogNote(
  logId: number,
  note: string,
  authorName: string
): Promise<void> {
  await ensureOverlayTables();
  const client = await getClient();
  const trimmed = note.trim().slice(0, 2000);
  await client.execute({
    sql: `UPDATE modification_log SET note = ?, note_by = ?, note_at = ? WHERE id = ?`,
    args: trimmed
      ? [trimmed, authorName, new Date().toISOString(), logId]
      : [null, null, null, logId],
  });
}

/** How many changes the compiler still has to look at — drives the pointer on
 * the admin page so a review pass can be picked up where it left off. */
export async function countUnreviewedLog(): Promise<number> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute(
    `SELECT COUNT(*) AS c FROM modification_log WHERE reviewed_at IS NULL`
  );
  return Number(res.rows[0]?.c ?? 0);
}

/** Every display name that appears anywhere in the history, for the rename
 * tool's picker. Includes names attached to notes and review ticks, not just
 * to changes. */
export async function listEditorNames(): Promise<{ name: string; changes: number }[]> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute(`
    SELECT name, SUM(n) AS n FROM (
      SELECT editor_name AS name, COUNT(*) AS n FROM modification_log
        WHERE editor_name IS NOT NULL AND editor_name <> '' GROUP BY editor_name
      UNION ALL
      SELECT note_by AS name, 0 AS n FROM modification_log
        WHERE note_by IS NOT NULL AND note_by <> '' GROUP BY note_by
      UNION ALL
      SELECT reviewed_by AS name, 0 AS n FROM modification_log
        WHERE reviewed_by IS NOT NULL AND reviewed_by <> '' GROUP BY reviewed_by
    ) GROUP BY name ORDER BY n DESC, name
  `);
  return res.rows.map((r) => ({ name: String(r.name), changes: Number(r.n ?? 0) }));
}

/** Rewrites a display name everywhere it appears in the history.
 *
 * Matched on the name itself rather than on editor_id, because the bootstrap
 * admin (authenticated by ADMIN_PASSWORD rather than a users row) has no id to
 * match on — and that account is exactly the one that ends up labelled with
 * whatever was typed into the email box at sign-in. Returns rows rewritten. */
export async function renameEditor(oldName: string, newName: string): Promise<number> {
  await ensureOverlayTables();
  const client = await getClient();
  const from = oldName.trim();
  const to = newName.trim().slice(0, 120);
  if (!from || !to || from === to) return 0;

  const targets: [string, string][] = [
    ["modification_log", "editor_name"],
    ["modification_log", "note_by"],
    ["modification_log", "reviewed_by"],
    ["editor_field_edits", "editor_name"],
    ["editor_deleted_records", "editor_name"],
    ["editor_records", "editor_name"],
  ];
  const results = await client.batch(
    targets.map(([table, column]) => ({
      sql: `UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`,
      args: [to, from],
    })),
    "write"
  );
  return results.reduce((sum, r) => sum + Number(r.rowsAffected ?? 0), 0);
}

/** Notes left on this editor's own changes — drives the "the compiler left you
 * a note" pointer they see when they sign in. */
export async function countNotesForEditor(editorName: string): Promise<number> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute({
    sql: `SELECT COUNT(*) AS c FROM modification_log
          WHERE note IS NOT NULL AND note <> '' AND editor_name = ?`,
    args: [editorName],
  });
  return Number(res.rows[0]?.c ?? 0);
}
