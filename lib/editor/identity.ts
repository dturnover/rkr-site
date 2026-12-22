import { getClient } from "@/lib/db/client";
import { computeRecordKey, movedKeyFor } from "@/lib/recordKey";
import { ensureRecordNumbersTable } from "@/lib/recordNumbers";
import { ensureOverlayTables } from "./overlay";

// Keeping a record's overrides, history and RKR number attached to it when the
// content its key is built from changes. Two separate problems:
//
//   findMovedKeys      — the COMPILER adopts a correction in his spreadsheet,
//                        so his file now produces a different key.
//   reattachSplitEdits — repairs records already split in two by a bug, fixed
//                        in Dec 2026, that re-filed a record under a new key
//                        on the edit after its key fields were corrected.

interface Override {
  record_key: string;
  field: string;
  value: string | null;
  record_id?: number | null;
}

/** The key a record has after its overrides are applied, if they change it. */
function keyAfter(key: string, overrides: Override[]): string {
  let moved = key;
  for (const o of overrides) moved = movedKeyFor(moved, o.field, o.value) ?? moved;
  return moved;
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const list = out.get(keyOf(item));
    if (list) list.push(item);
    else out.set(keyOf(item), [item]);
  }
  return out;
}

/** Corrected key → the key the record is really filed under, for every record
 * whose key-forming fields were corrected on the site.
 *
 * Left out wherever it wouldn't be certain: two records corrected to the same
 * key, or a key that already has an RKR number of its own and so already
 * belongs to an established record. */
export async function findMovedKeys(
  fieldEdits: Override[],
  editorRecords: { record_key: string; data: Record<string, string | null> }[]
): Promise<Map<string, string>> {
  const moved = new Map<string, string | null>();
  const add = (to: string, from: string) => {
    if (to !== from) moved.set(to, moved.has(to) ? null : from);
  };
  for (const [key, edits] of groupBy(fieldEdits, (e) => e.record_key)) add(keyAfter(key, edits), key);
  for (const r of editorRecords) add(computeRecordKey(r.data), r.record_key);

  await ensureRecordNumbersTable();
  const client = await getClient();
  const candidates = [...moved.keys()];
  for (let i = 0; i < candidates.length; i += 1000) {
    const chunk = candidates.slice(i, i + 1000);
    const res = await client.execute({
      sql: `SELECT record_key FROM record_numbers WHERE record_key IN (${chunk.map(() => "?").join(", ")})`,
      args: chunk,
    });
    for (const r of res.rows) moved.set(String(r.record_key), null);
  }
  return new Map([...moved].filter((e): e is [string, string] => e[1] !== null));
}

/** Rejoins records the old bug split. Returns the live row ids it touched.
 *
 * Only acts on proof: the stray overrides must carry the same row id as the
 * original record's AND sit under exactly the key its corrections lead to, and
 * no OTHER live record may be using that key.
 * Safe to run repeatedly; with nothing split it is one small read. */
export async function reattachSplitEdits(): Promise<number[]> {
  await ensureOverlayTables();
  await ensureRecordNumbersTable();
  const client = await getClient();
  const touched = new Set<number>();

  // Each pass can expose another link (matrix corrected twice), hence the loop.
  for (let pass = 0; pass < 10; pass++) {
    const edits = (
      await client.execute(
        `SELECT record_key, field, value, record_id FROM editor_field_edits WHERE record_id IS NOT NULL`
      )
    ).rows as unknown as (Override & { record_id: number })[];
    const byRecord = groupBy(edits, (e) => `${e.record_id}`);

    const splits: { from: string; to: string; id: number; data?: string }[] = [];
    for (const group of byRecord.values()) {
      const byKey = groupBy(group, (e) => e.record_key);
      for (const [key, own] of byKey) {
        const stray = keyAfter(key, own);
        if (stray !== key && byKey.has(stray)) {
          splits.push({ from: stray, to: key, id: Number(group[0].record_id) });
          break; // one per record per pass; the keys just changed
        }
      }
    }

    // A record added on the site has no overrides of its own to compare, but
    // its creation entry in the log ties its key to the row id.
    const added = await client.execute(
      `SELECT r.record_key, r.data, l.record_id FROM editor_records r
         JOIN modification_log l ON l.record_key = r.record_key AND l.action = 'new'`
    );
    for (const r of added.rows) {
      const data = JSON.parse(String(r.data)) as Record<string, string | null>;
      const [from, to] = [computeRecordKey(data), String(r.record_key)];
      if (from === to) continue;
      const stray = (byRecord.get(`${r.record_id}`) ?? []).filter((e) => e.record_key === from);
      if (stray.length === 0) continue;
      for (const e of stray) data[e.field] = e.value;
      splits.push({ from, to, id: Number(r.record_id), data: JSON.stringify(data) });
    }

    let rejoined = 0;
    for (const { from, to, id, data } of splits) {
      const inUse = await client.execute({
        sql: `SELECT 1 FROM records WHERE record_key = ? AND id <> ? LIMIT 1`,
        args: [from, id],
      });
      if (inUse.rows.length > 0) continue;
      await client.batch(
        [
          data
            ? { sql: `UPDATE editor_records SET data = ? WHERE record_key = ?`, args: [data, to] }
            : {
                // The stray edit is the later one, so its value wins; the base
                // stays the compiler's original.
                sql: `INSERT INTO editor_field_edits
                        (record_key, field, value, base_value, has_base, record_label, record_id, editor_id, editor_name, updated_at)
                      SELECT ?, field, value, base_value, has_base, record_label, record_id, editor_id, editor_name, updated_at
                        FROM editor_field_edits WHERE record_key = ? AND record_id = ?
                      ON CONFLICT(record_key, field) DO UPDATE SET
                        value = excluded.value, editor_id = excluded.editor_id,
                        editor_name = excluded.editor_name, updated_at = excluded.updated_at`,
                args: [to, from, id],
              },
          { sql: `DELETE FROM editor_field_edits WHERE record_key = ? AND record_id = ?`, args: [from, id] },
          { sql: `UPDATE records SET record_key = ? WHERE id = ? AND record_key = ?`, args: [to, id, from] },
          { sql: `UPDATE modification_log SET record_key = ? WHERE record_key = ? AND record_id = ?`, args: [to, from, id] },
          // A number handed out under the stray key is retired, not deleted:
          // numbers are never reissued, and the next one is MAX + 1.
          {
            sql: `UPDATE record_numbers SET record_key = 'retired:' || number || ':' || record_key
                   WHERE record_key = ? AND NOT EXISTS (SELECT 1 FROM records WHERE record_key = ?)`,
            args: [from, from],
          },
        ],
        "write"
      );
      touched.add(id);
      rejoined++;
    }
    if (rejoined === 0) break;
  }
  return [...touched];
}
