import {
  formatRecordNumber,
  getRecordIdByNumber,
  getRecordIdByNumberUncached,
  parseRecordNumber,
} from "@/lib/recordNumbers";
import { getRecordById } from "@/lib/queries/records";
import { FLAG_RECORD_NUMBERS, isEnabled } from "@/lib/settings";

// A record is reachable by two different names in this one URL segment:
//
//   /records/48213         the row id — what every internal link, the sitemap
//                          and every already-indexed URL uses
//   /records/RKR-000123    the permanent catalogue number (lib/recordNumbers.ts)
//
// The two namespaces overlap as bare integers, which is exactly why the
// catalogue number is only ever recognised in its prefixed form. A plain "123"
// is always a row id and is never quietly reinterpreted as catalogue number
// 123 — those are two different records, and guessing between them would hand
// a reader the wrong one.
//
// The row id stays canonical (see generateMetadata): the 135k already-indexed
// URLs are built on it, and pointing search engines at a second address for
// every page is not a change to make as a side effect of adding a number.
export async function resolveRecordId(segment: string): Promise<number | null> {
  const catalogueNumber = parseRecordNumber(segment);
  if (catalogueNumber != null) {
    // Gated with the display: if the compiler switches catalogue numbers off,
    // the addresses they created stop resolving too, rather than lingering as
    // the one part of a disabled feature still answering.
    if (!(await isEnabled(FLAG_RECORD_NUMBERS))) return null;
    return await getRecordIdByNumber(catalogueNumber);
  }
  // Only the exact form the site itself links to. parseInt read "0123",
  // "123abc" and "123.9" all as record 123 — and since the record page is
  // cached per URL, each of those spellings was its own cache entry: a fresh
  // render and fresh database reads for a page already cached under /records/123.
  // Anything generating URLs could walk that forever for free. Nothing on the
  // site links to those forms, so they are simply not records.
  if (!/^[1-9]\d{0,9}$/.test(segment)) return null;
  const rowId = Number(segment);
  return Number.isSafeInteger(rowId) ? rowId : null;
}

/** The record a /records/<segment> URL shows, or null for "Not Found".
 *
 * Self-healing for catalogue numbers. "RKR-065281 → row 1234" is cached for a
 * week, and an import gives corrected records new row ids. When a flush is
 * missed — the Dec 13 upload's was, and the compiler found the modification
 * log's links answering "Not Found" for days — the cached id points at a row
 * that no longer exists. So before a NUMBER is declared missing, ask the
 * database once, uncached. It costs one indexed lookup, only on the way to a
 * 404, and the page it then renders is what gets cached. A plain row id gets
 * no second look: a row id that's gone really is gone. */
export async function resolveRecord(
  segment: string
): Promise<{ id: number; record: NonNullable<Awaited<ReturnType<typeof getRecordById>>> } | null> {
  const id = await resolveRecordId(segment);
  const record = id != null ? await getRecordById(id) : null;
  if (id != null && record) return { id, record };

  const n = parseRecordNumber(segment);
  if (n == null || !(await isEnabled(FLAG_RECORD_NUMBERS))) return null;
  const fresh = await getRecordIdByNumberUncached(n).catch(() => null);
  if (fresh == null || fresh === id) return null;
  const freshRecord = await getRecordById(fresh);
  return freshRecord ? { id: fresh, record: freshRecord } : null;
}

/** The one spelling of a catalogue-number URL: "RKR-000123".
 *
 * parseRecordNumber is deliberately forgiving — it reads what people type
 * ("rkr 123", "RKR000123") — which is right for a search box and wrong for a
 * cached URL, where every spelling is a separate cache entry. Returns the
 * canonical segment when `segment` is a catalogue number written some other
 * way, so the page can redirect there; null when it is already canonical or
 * isn't a catalogue number at all. Bounded in length so a segment padded with
 * a thousand zeros doesn't count as a spelling worth redirecting. */
export function canonicalRecordNumberSegment(segment: string): string | null {
  if (segment.length > 24) return null;
  const n = parseRecordNumber(segment);
  if (n == null) return null;
  const canonical = formatRecordNumber(n);
  return canonical === segment ? null : canonical;
}
