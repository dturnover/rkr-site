import { getClient } from "@/lib/db/client";
import { CATALOG_FTS_COLUMNS, CATALOG_FTS_SOURCE_EXPR, NORM_COLUMN } from "@/lib/db/ddl";
import { ensureOnce } from "@/lib/db/ensureOnce";
import { computeRecordKey } from "@/lib/recordKey";
import { assignRecordNumber } from "@/lib/recordNumbers";
import { deriveYearSort, nullIfBlank } from "@/lib/recordValues";

// The editor overlay: everything editors change lives here, in tables OUTSIDE
// the import-swap set, so it survives every CSV upload and is re-applied on
// top of dad's refreshed base data (Phase 3).
//
//  - editor_field_edits : per-field overrides on EXISTING (base) records.
//  - editor_records     : brand-new records editors added (not in dad's file).
//  - modification_log   : an audit trail of every change (who/what/when).
//
// A record is identified by a content-derived KEY (matrix number first, then
// label number + artist + title) rather than its row id, because ids are
// reassigned on every import — the key is what lets an edit re-attach to the
// same song after dad re-uploads. See lib/recordKey.ts.

/** SQL mirror of normKey() in lib/recordKey.ts, for the one-off backfill of record_key on a
 * catalogue imported before that column existed. Lower-cases, turns tabs and
 * newlines into spaces, collapses runs of spaces, and trims. The nested
 * replaces collapse runs of up to 16 spaces, well past anything the catalogue
 * actually contains; a row whose value somehow exceeds that just keeps a key
 * the next upload will correct, since the importer recomputes it properly. */
function sqlNormKey(column: string): string {
  let expr = `lower(coalesce(${column}, ''))`;
  for (const ch of ["char(9)", "char(10)", "char(13)"]) expr = `replace(${expr}, ${ch}, ' ')`;
  for (let i = 0; i < 4; i++) expr = `replace(${expr}, '  ', ' ')`;
  return `trim(${expr})`;
}

async function addColumnIfMissing(
  table: string,
  column: string,
  decl: string
): Promise<boolean> {
  const client = await getClient();
  const info = await client.execute(`PRAGMA table_info(${table})`);
  // No rows at all means the table doesn't exist yet (PRAGMA doesn't error on
  // a missing table). Nothing to migrate — whatever creates it will include
  // the column. Relevant on a fresh database, where `records` only appears
  // with the first catalogue upload.
  if (info.rows.length === 0) return false;
  if (info.rows.some((r) => String((r as unknown as { name: string }).name) === column)) return true;
  await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  return true;
}

/** Fills in record_key for a catalogue imported before that column existed.
 * Only an import writes the column, so without this every record loaded
 * earlier has no key until the next upload — and the modification log can't
 * link to any of them in the meantime. Returns how many rows were filled.
 *
 * Deliberately one server-side UPDATE rather than reading 135k rows out to
 * compute keys in JavaScript and writing them back. Guarded by an
 * index-backed existence check, so it costs nothing once it has run. */
async function backfillRecordKeys(): Promise<number> {
  const client = await getClient();
  const pending = await client.execute(`SELECT 1 FROM records WHERE record_key IS NULL LIMIT 1`);
  if (pending.rows.length === 0) return 0;

  const res = await client.execute(`
    UPDATE records SET record_key = CASE
      WHEN ${sqlNormKey("matrix_number")} <> ''
        THEN 'mx:' || ${sqlNormKey("matrix_number")}
      ELSE 'lk:' || ${sqlNormKey("label_number")}
                || '|' || ${sqlNormKey("artist")}
                || '|' || ${sqlNormKey("title")}
    END
    WHERE record_key IS NULL
  `);
  return Number(res.rowsAffected ?? 0);
}

export const ensureOverlayTables = ensureOnce(async () => {
  const client = await getClient();
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS editor_field_edits (
      record_key   TEXT NOT NULL,
      field        TEXT NOT NULL,
      value        TEXT,
      base_value   TEXT,
      has_base     INTEGER NOT NULL DEFAULT 0,
      record_label TEXT,
      record_id    INTEGER,
      editor_id    INTEGER,
      editor_name  TEXT,
      updated_at   TEXT NOT NULL,
      PRIMARY KEY (record_key, field)
    );
    CREATE TABLE IF NOT EXISTS editor_records (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      record_key  TEXT NOT NULL UNIQUE,
      data        TEXT NOT NULL,
      editor_id   INTEGER,
      editor_name TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );
    -- Records an editor has removed. Deleting only from the records table
    -- would be undone by the next catalogue upload, which rebuilds from the
    -- compiler's spreadsheet, so a deletion is stored here as a tombstone
    -- and the import skips any row whose key matches (streamTargetRows).
    CREATE TABLE IF NOT EXISTS editor_deleted_records (
      record_key   TEXT PRIMARY KEY,
      record_label TEXT,
      editor_id    INTEGER,
      editor_name  TEXT,
      deleted_at   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS modification_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      record_key  TEXT,
      record_id   INTEGER,
      action      TEXT NOT NULL,
      field       TEXT,
      old_value   TEXT,
      new_value   TEXT,
      editor_id   INTEGER,
      editor_name TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_modlog_key ON modification_log(record_key);
    CREATE INDEX IF NOT EXISTS idx_modlog_created ON modification_log(created_at);
  `);

  // Migrate pre-existing editor_field_edits tables that lack the new
  // columns (added for the 3-way merge and the edits admin view).
  await addColumnIfMissing("editor_field_edits", "base_value", "TEXT");
  await addColumnIfMissing("editor_field_edits", "has_base", "INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing("editor_field_edits", "record_label", "TEXT");
  await addColumnIfMissing("editor_field_edits", "record_id", "INTEGER");

  // The compiler's review pass over the log: a tick for "I've checked this
  // one", and a note back to the editor who made the change (so a query
  // doesn't have to happen over email).
  await addColumnIfMissing("modification_log", "reviewed_at", "TEXT");
  await addColumnIfMissing("modification_log", "reviewed_by", "TEXT");
  await addColumnIfMissing("modification_log", "note", "TEXT");
  await addColumnIfMissing("modification_log", "note_at", "TEXT");
  await addColumnIfMissing("modification_log", "note_by", "TEXT");

  // `records` is rebuilt by the importer, which creates the column itself
  // (lib/db/ddl.ts) — but a catalogue imported before that existed, or one
  // brought back by restorePrevious from an older generation, won't have
  // it. Added here so the log's record lookups always have a column to
  // match on. Backfilling the values isn't possible from SQL (the key is
  // derived in JS); the next upload fills them in.
  if (await addColumnIfMissing("records", "record_key", "TEXT")) {
    await client.execute(
      `CREATE INDEX IF NOT EXISTS idx_records_record_key ON records(record_key)`
    );
    await backfillRecordKeys();
  }

  // Backfill the "base" (dad's value when the edit was first made) for
  // existing edits from the earliest modification-log entry for that
  // record+field. Only marks has_base=1 where such an entry exists; edits
  // without a known base fall back to "correction always wins".
  await client.execute(`
    UPDATE editor_field_edits
       SET base_value = (
             SELECT ml.old_value FROM modification_log ml
              WHERE ml.record_key = editor_field_edits.record_key
                AND ml.field = editor_field_edits.field
              ORDER BY ml.id ASC LIMIT 1
           ),
           has_base = 1
     WHERE has_base = 0
       AND EXISTS (
             SELECT 1 FROM modification_log ml
              WHERE ml.record_key = editor_field_edits.record_key
                AND ml.field = editor_field_edits.field
           )
  `);
});

// Every field an editor may change (mirrors the records columns, minus the
// derived id / _norm / year_sort columns, which this module recomputes).
export const EDITABLE_FIELDS = [
  "artist", "artist_credit", "title", "title_credit",
  "matrix_number", "label_number", "label", "country", "format",
  // Source column J, shown as "Issue Notes" — "pre", "reissue" and the like.
  // It was displayed on the record page but missing from this list, so it was
  // the one visible field an editor could read and not correct (reported by
  // the compiler, who wanted to remove a "pre" and found nowhere to do it).
  "pressing",
  "producer", "year", "riddim", "version", "genre", "notes",
  "song_origin", "additions",
  "b_side_artist", "b_side_artist_credit", "b_side_title",
  "b_side_title_credit", "b_side_matrix_number", "b_side_label_number",
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

export function isEditableField(value: string): value is EditableField {
  return (EDITABLE_FIELDS as readonly string[]).includes(value);
}

// SQL fragments to refresh both FTS tables for a single record id.
const CATALOG_EXPRS = CATALOG_FTS_COLUMNS.map((c) => CATALOG_FTS_SOURCE_EXPR[c]).join(", ");
function ftsRefreshStatements(id: number) {
  return [
    { sql: `DELETE FROM records_fts WHERE rowid = ?`, args: [id] },
    {
      sql: `INSERT INTO records_fts(rowid, title, title_credit, artist, artist_credit, notes)
            SELECT id, title, title_credit, artist, artist_credit, notes FROM records WHERE id = ?`,
      args: [id],
    },
    { sql: `DELETE FROM records_catalog_fts WHERE rowid = ?`, args: [id] },
    {
      sql: `INSERT INTO records_catalog_fts(rowid, ${CATALOG_FTS_COLUMNS.join(", ")})
            SELECT id, ${CATALOG_EXPRS} FROM records WHERE id = ?`,
      args: [id],
    },
  ];
}

export interface EditorInfo {
  uid: number | "env-admin";
  name: string;
}

type Statement = { sql: string; args: (string | number | null)[] };
type Fields = Record<EditableField, string | null>;

/** The bootstrap admin has no users row, so no id to store. */
function editorId(editor: EditorInfo): number | null {
  return typeof editor.uid === "number" ? editor.uid : null;
}

/** Sets one field on the live row, along with the columns derived from it, so
 * browse, sort and search keep working (same derivation the importer uses). */
function setFieldStatement(id: number, field: EditableField, value: string | null): Statement {
  const set: [string, string | number | null][] = [[field, value]];
  const norm = (NORM_COLUMN as Record<string, string>)[field];
  if (norm) set.push([norm, value?.toLowerCase() ?? null]);
  if (field === "year") set.push(["year_sort", deriveYearSort(value)]);
  return {
    sql: `UPDATE records SET ${set.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`,
    args: [...set.map(([, v]) => v), id],
  };
}

function logStatement(entry: {
  key: string;
  recordId: number | null;
  action: "new" | "modified" | "deleted" | "restored" | "reverted";
  field?: string;
  oldValue?: string | null;
  newValue?: string | null;
  editorId: number | null;
  editorName: string;
  at: string;
}): Statement {
  return {
    sql: `INSERT INTO modification_log
            (record_key, record_id, action, field, old_value, new_value, editor_id, editor_name, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      entry.key, entry.recordId, entry.action, entry.field ?? null,
      entry.oldValue ?? null, entry.newValue ?? null, entry.editorId, entry.editorName, entry.at,
    ],
  };
}

/** A live record as the overlay sees it, or null if the id is gone. */
async function loadForEdit(id: number) {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute({
    sql: `SELECT record_key, ${EDITABLE_FIELDS.join(", ")} FROM records WHERE id = ? LIMIT 1`,
    args: [id],
  });
  if (!res.rows[0]) return null;
  const { record_key, ...fields } = { ...res.rows[0] } as unknown as Fields & { record_key: string | null };
  const current = Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, fields[f]])) as Fields;

  // The STORED key, never a recomputed one. This used to recompute it, so once
  // a matrix number had been corrected, the NEXT edit filed itself under a
  // different key and re-pinned the row to it: the RKR number vanished from
  // the page, and the upload after that dropped the edit.
  const key = record_key || computeRecordKey(current);
  const added = await client.execute({
    sql: `SELECT 1 FROM editor_records WHERE record_key = ? LIMIT 1`,
    args: [key],
  });
  return {
    current,
    key,
    // For the admin lists: overrides are filed by key, which isn't readable.
    label: [nullIfBlank(current.artist), nullIfBlank(current.title)].filter(Boolean).join(" – ") || null,
    isEditorRecord: added.rows.length > 0,
  };
}

export interface FieldChange {
  field: EditableField;
  oldValue: string | null;
  newValue: string | null;
}

/** Applies an editor's field changes to an existing record: updates the live
 * row, stores the override so it survives re-import, refreshes the search
 * index, and logs each change.
 *
 * Returns what changed, because the caller decides from it what to drop from
 * the cache: only a browse-category field affects the browse indexes, and a
 * changed label number moves the record out of one release into another, so
 * the OLD release's pages need flushing too. See lib/cacheTags.ts. */
export async function applyFieldEdits(
  recordId: number,
  incoming: Partial<Fields>,
  editor: EditorInfo
): Promise<FieldChange[]> {
  const record = await loadForEdit(recordId);
  if (!record) return [];
  const { current, key, label, isEditorRecord } = record;

  const changes: FieldChange[] = [];
  for (const field of EDITABLE_FIELDS) {
    if (!(field in incoming)) continue;
    const newValue = nullIfBlank(incoming[field]);
    const oldValue = nullIfBlank(current[field]);
    if (newValue !== oldValue) changes.push({ field, oldValue, newValue });
  }
  if (changes.length === 0) return [];

  const now = new Date().toISOString();
  const statements: Statement[] = [];
  for (const { field, oldValue, newValue } of changes) {
    statements.push(setFieldStatement(recordId, field, newValue));

    // An editor-added record carries its own full state in editor_records
    // (refreshed below); only the compiler's own records need an override.
    if (!isEditorRecord) {
      // base_value is the compiler's value at the FIRST edit. A later edit to
      // the same field is a conflict, and deliberately leaves base_value alone:
      // the 3-way import merge compares his new uploads against it.
      statements.push({
        sql: `INSERT INTO editor_field_edits
                (record_key, field, value, base_value, has_base, record_label, record_id, editor_id, editor_name, updated_at)
              VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
              ON CONFLICT(record_key, field) DO UPDATE SET
                value = excluded.value, record_label = excluded.record_label,
                record_id = excluded.record_id, editor_id = excluded.editor_id,
                editor_name = excluded.editor_name, updated_at = excluded.updated_at`,
        args: [key, field, newValue, oldValue, label, recordId, editorId(editor), editor.name, now],
      });
    }

    statements.push(
      logStatement({
        key, recordId, action: "modified", field, oldValue, newValue,
        editorId: editorId(editor), editorName: editor.name, at: now,
      })
    );
  }

  // Fills in the key on a row that predates the column; otherwise a no-op.
  statements.push({ sql: `UPDATE records SET record_key = ? WHERE id = ?`, args: [key, recordId] });
  statements.push(...ftsRefreshStatements(recordId));

  if (isEditorRecord) {
    const merged = { ...current };
    for (const { field, newValue } of changes) merged[field] = newValue;
    statements.push({
      sql: `UPDATE editor_records SET data = ?, editor_id = ?, editor_name = ?, updated_at = ? WHERE record_key = ?`,
      args: [JSON.stringify(merged), editorId(editor), editor.name, now, key],
    });
  }

  await (await getClient()).batch(statements, "write");
  return changes;
}

/** Creates a brand-new record (not in dad's file). Inserts it live, stores it
 * in editor_records so it survives re-import, indexes it, and logs it.
 * Returns the new record id. */
export async function createRecord(incoming: Partial<Fields>, editor: EditorInfo): Promise<number> {
  await ensureOverlayTables();
  const client = await getClient();

  const fields = Object.fromEntries(
    EDITABLE_FIELDS.map((f) => [f, nullIfBlank(incoming[f])])
  ) as Fields;
  const key = computeRecordKey(fields);

  // Explicit id = max+1 rather than relying on AUTOINCREMENT, which can behave
  // unexpectedly right after the import swap reseeds the table.
  const maxRes = await client.execute(`SELECT COALESCE(MAX(id), 0) AS m FROM records`);
  const newId = Number(maxRes.rows[0]?.m ?? 0) + 1;

  const row: Record<string, string | number | null> = {
    id: newId,
    ...fields,
    year_sort: deriveYearSort(fields.year),
    record_key: key,
  };
  for (const [field, norm] of Object.entries(NORM_COLUMN)) {
    row[norm] = fields[field as EditableField]?.toLowerCase() ?? null;
  }

  const now = new Date().toISOString();
  await client.batch(
    [
      {
        sql: `INSERT INTO records (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`,
        args: Object.values(row),
      },
      ...ftsRefreshStatements(newId),
      {
        sql: `INSERT INTO editor_records (record_key, data, editor_id, editor_name, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(record_key) DO UPDATE SET
                data = excluded.data, updated_at = excluded.updated_at`,
        args: [key, JSON.stringify(fields), editorId(editor), editor.name, now, now],
      },
      logStatement({
        key, recordId: newId, action: "new", newValue: fields.title,
        editorId: editorId(editor), editorName: editor.name, at: now,
      }),
    ],
    "write"
  );

  // Its catalogue number now, not at the next upload — otherwise a new record
  // shows no number and the modification log falls back to the raw row id.
  // Outside the batch on purpose: a failure here must not undo the record,
  // and "Assign missing numbers" on /admin catches anything left over.
  await assignRecordNumber(key).catch(() => null);
  return newId;
}

/** Reads the whole overlay for the import merge (Phase 3): every field
 * override and every editor-added record. Both sets are editor-generated and
 * modest in size, so loading them into memory to merge against the parsed CSV
 * is fine. Ensures the tables exist first, so a first-ever import on a fresh
 * database just gets two empty lists and behaves exactly as before. */
export async function getOverlayForMerge(): Promise<{
  fieldEdits: {
    record_key: string;
    field: string;
    value: string | null;
    base_value: string | null;
    has_base: boolean;
  }[];
  editorRecords: { record_key: string; data: Record<string, string | null> }[];
  deletedKeys: string[];
}> {
  await ensureOverlayTables();
  const client = await getClient();
  const fe = await client.execute(
    `SELECT record_key, field, value, base_value, has_base FROM editor_field_edits`
  );
  const er = await client.execute(`SELECT record_key, data FROM editor_records`);
  const del = await client.execute(`SELECT record_key FROM editor_deleted_records`);
  return {
    deletedKeys: del.rows.map((r) => String(r.record_key)),
    fieldEdits: fe.rows.map((r) => ({
      record_key: String(r.record_key),
      field: String(r.field),
      value: r.value == null ? null : String(r.value),
      base_value: r.base_value == null ? null : String(r.base_value),
      has_base: Number(r.has_base) === 1,
    })),
    editorRecords: er.rows.map((r) => {
      let data: Record<string, string | null> = {};
      try {
        data = JSON.parse(String(r.data));
      } catch {
        data = {};
      }
      return { record_key: String(r.record_key), data };
    }),
  };
}

export interface FieldEditRow {
  record_key: string;
  field: string;
  value: string | null;
  base_value: string | null;
  has_base: boolean;
  record_label: string | null;
  record_id: number | null;
  editor_name: string | null;
  updated_at: string;
}

/** All active field overrides, newest first — for the admin "Edits" view. */
export async function listFieldEdits(): Promise<FieldEditRow[]> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute(
    `SELECT record_key, field, value, base_value, has_base, record_label, record_id, editor_name, updated_at
     FROM editor_field_edits ORDER BY updated_at DESC`
  );
  return res.rows.map((r) => ({
    record_key: String(r.record_key),
    field: String(r.field),
    value: r.value == null ? null : String(r.value),
    base_value: r.base_value == null ? null : String(r.base_value),
    has_base: Number(r.has_base) === 1,
    record_label: r.record_label == null ? null : String(r.record_label),
    record_id: r.record_id == null ? null : Number(r.record_id),
    editor_name: r.editor_name == null ? null : String(r.editor_name),
    updated_at: String(r.updated_at),
  }));
}

export interface DeletedRecordRow {
  record_key: string;
  record_label: string | null;
  editor_name: string | null;
  deleted_at: string;
}

/** Removes a record from the live catalogue.
 *
 * A plain DELETE would be silently undone by the next catalogue upload, which
 * rebuilds from the compiler's spreadsheet — so the removal is also recorded as
 * a tombstone that the importer honours (see streamTargetRows). An
 * editor-CREATED record has no spreadsheet row to come back from, so that case
 * just drops its editor_records entry instead of leaving a tombstone behind.
 * Any field overrides for the record are cleared too: they have nothing left to
 * apply to, and would otherwise linger in the overrides list forever.
 *
 * Returns false when the id no longer resolves to a record. */
export async function deleteRecord(recordId: number, editor: EditorInfo): Promise<boolean> {
  const record = await loadForEdit(recordId);
  if (!record) return false;
  const { key, label, isEditorRecord } = record;

  const now = new Date().toISOString();
  await (await getClient()).batch(
    [
      { sql: `DELETE FROM records WHERE id = ?`, args: [recordId] },
      { sql: `DELETE FROM records_fts WHERE rowid = ?`, args: [recordId] },
      { sql: `DELETE FROM records_catalog_fts WHERE rowid = ?`, args: [recordId] },
      { sql: `DELETE FROM editor_field_edits WHERE record_key = ?`, args: [key] },
      isEditorRecord
        ? { sql: `DELETE FROM editor_records WHERE record_key = ?`, args: [key] }
        : {
            sql: `INSERT INTO editor_deleted_records (record_key, record_label, editor_id, editor_name, deleted_at)
                  VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(record_key) DO UPDATE SET
                    record_label = excluded.record_label, editor_id = excluded.editor_id,
                    editor_name = excluded.editor_name, deleted_at = excluded.deleted_at`,
            args: [key, label, editorId(editor), editor.name, now],
          },
      logStatement({
        key, recordId, action: "deleted", oldValue: label,
        editorId: editorId(editor), editorName: editor.name, at: now,
      }),
    ],
    "write"
  );
  return true;
}

/** Deleted base records, newest first — for the admin view. Editor-created
 * records aren't listed: deleting one removes it outright, nothing to restore. */
export async function listDeletedRecords(): Promise<DeletedRecordRow[]> {
  await ensureOverlayTables();
  const client = await getClient();
  const res = await client.execute(
    `SELECT record_key, record_label, editor_name, deleted_at
     FROM editor_deleted_records ORDER BY deleted_at DESC`
  );
  return res.rows.map((r) => ({
    record_key: String(r.record_key),
    record_label: r.record_label == null ? null : String(r.record_label),
    editor_name: r.editor_name == null ? null : String(r.editor_name),
    deleted_at: String(r.deleted_at),
  }));
}

/** Lifts a tombstone. The row itself returns on the next catalogue upload,
 * since that's what re-materialises the compiler's data. */
export async function restoreDeletedRecord(recordKey: string, editor: EditorInfo): Promise<void> {
  await ensureOverlayTables();
  await (await getClient()).batch(
    [
      { sql: `DELETE FROM editor_deleted_records WHERE record_key = ?`, args: [recordKey] },
      logStatement({
        key: recordKey, recordId: null, action: "restored",
        editorId: editorId(editor), editorName: editor.name, at: new Date().toISOString(),
      }),
    ],
    "write"
  );
}

/** Removes a field override: reverts the live record's field back to dad's
 * original value (the stored base) when we can still locate that record, then
 * deletes the edit so it no longer re-applies on import. `recordId` is the
 * record reverted in place, or null when the live value will only correct
 * itself on the next upload. */
export async function removeFieldEdit(
  recordKey: string,
  field: string
): Promise<{ recordId: number | null; removedValue: string | null }> {
  const nothing = { recordId: null, removedValue: null };
  if (!isEditableField(field)) return nothing;
  await ensureOverlayTables();
  const client = await getClient();

  const res = await client.execute({
    sql: `SELECT value, base_value, record_id FROM editor_field_edits WHERE record_key = ? AND field = ? LIMIT 1`,
    args: [recordKey, field],
  });
  const edit = res.rows[0] as unknown as
    | { value: string | null; base_value: string | null; record_id: number | null }
    | undefined;
  if (!edit) return nothing;

  // Found by key, because the row id stored with the edit goes stale at the
  // next upload. A key can be shared by duplicate entries, so more than one
  // match only counts if the stored id picks one out.
  const rows = await client.execute({ sql: `SELECT id FROM records WHERE record_key = ?`, args: [recordKey] });
  const ids = rows.rows.map((r) => Number(r.id));
  const recordId = ids.find((id) => id === Number(edit.record_id)) ?? (ids.length === 1 ? ids[0] : null);

  const statements: Statement[] = [
    { sql: `DELETE FROM editor_field_edits WHERE record_key = ? AND field = ?`, args: [recordKey, field] },
  ];
  if (recordId != null) {
    statements.push(
      setFieldStatement(recordId, field, edit.base_value),
      ...ftsRefreshStatements(recordId),
      logStatement({
        key: recordKey, recordId, action: "reverted", field,
        oldValue: edit.value ?? "", newValue: edit.base_value,
        editorId: null, editorName: "admin (edit removed)", at: new Date().toISOString(),
      })
    );
  }
  await client.batch(statements, "write");
  return { recordId, removedValue: edit.value };
}
