// A record's identity: the content-derived key that overrides, deletions, history
// and the RKR number are all filed under. Row ids can't do this job — an import
// gives every corrected record a new one.
//
// The key is worked out from the COMPILER'S values and then stored on the row
// (records.record_key). Always use the stored one. Working it out again from a
// row an editor has corrected can give a different key, and anything filed
// under that is lost at the next upload.

function normKey(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Content-derived identity: matrix number if present, else label number +
 * artist + title. Stable across imports (unlike the row id), so an edit
 * re-attaches to the same song after dad re-uploads. */
export function computeRecordKey(r: {
  matrix_number?: string | null;
  label_number?: string | null;
  artist?: string | null;
  title?: string | null;
}): string {
  const mx = normKey(r.matrix_number);
  if (mx) return `mx:${mx}`;
  return `lk:${normKey(r.label_number)}|${normKey(r.artist)}|${normKey(r.title)}`;
}

/** The key a record MOVED TO, worked out from the change that moved it.
 *
 * computeRecordKey is derived from the record's own content — the matrix
 * number, or failing that label number + artist + title. So an editor
 * correcting any of those fields changes the key its content produces. The row
 * keeps its original key, but once the compiler makes the same correction in
 * his spreadsheet, his file produces the new one. The import uses this to
 * recognise the record (lib/editor/identity.ts), and the modification log uses
 * it to find records that were rebuilt under a new key before it did.
 *
 * The log entry, though, records the correction that did it: matrix_number
 * "F&R" -> "FBT 7754 FtR". So the new key is not guessed at, it is rebuilt
 * from the recorded fact. A matrix correction gives the whole key outright; a
 * label-number, artist or title correction on a record that had no matrix
 * number replaces just that one component of the old lk: key.
 *
 * Returns null wherever the change cannot move the key (an mx: key is
 * unaffected by an artist edit) or the old key can't be taken apart. */
export function movedKeyFor(
  oldKey: string,
  field: string | null | undefined,
  newValue: string | null | undefined
): string | null {
  if (!field) return null;
  const value = (newValue ?? "").trim();

  // A matrix number always wins the key outright, so a new one names the whole
  // new key regardless of what the old one was. Clearing it drops the record
  // back to an lk: key built from three fields, only one of which is in hand —
  // not reconstructable, so left alone.
  if (field === "matrix_number") return value ? `mx:${normKey(value)}` : null;

  // Everything below only moves the key of a record that has NO matrix number.
  if (!oldKey.startsWith("lk:")) return null;
  const index = field === "label_number" ? 0 : field === "artist" ? 1 : field === "title" ? 2 : -1;
  if (index < 0) return null;

  // A value containing the separator would split into the wrong number of
  // pieces; rebuilding from that would produce a key for some other record.
  const parts = oldKey.slice(3).split("|");
  if (parts.length !== 3) return null;
  parts[index] = normKey(value);
  return `lk:${parts.join("|")}`;
}
