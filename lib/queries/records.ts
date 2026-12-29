import { unstable_cache } from "next/cache";
import { getClient } from "@/lib/db/client";
import { RECORD_PAGES_TAG, recordTag } from "@/lib/cacheTags";

export interface RecordDetail {
  id: number;
  // The content-derived identity (lib/recordKey.ts computeRecordKey), as
  // stored on the row. Needed to look up the record's permanent catalogue
  // number, which is filed against this and not against the id. Read the
  // STORED value rather than recomputing it: an editor changing artist, title
  // or matrix number would change what computeRecordKey returns, but the row
  // stays pinned to the key the overlay filed it under (see applyFieldEdits).
  record_key: string | null;
  /** The permanent catalogue number (lib/recordNumbers.ts), joined in here so a
   * record view costs one query rather than two. Null when the record has no
   * number yet. */
  catalogue_number: number | null;
  artist: string | null;
  artist_credit: string | null;
  title: string | null;
  title_credit: string | null;
  matrix_number: string | null;
  label_number: string | null;
  label: string | null;
  country: string | null;
  format: string | null;
  pressing: string | null;
  producer: string | null;
  year: string | null;
  riddim: string | null;
  version: string | null;
  genre: string | null;
  notes: string | null;
  song_origin: string | null;
  additions: string | null;
  b_side_artist: string | null;
  b_side_artist_credit: string | null;
  b_side_title: string | null;
  b_side_title_credit: string | null;
  b_side_matrix_number: string | null;
  b_side_label_number: string | null;
}

// The uncached read; getRecordById below is what callers use. No cookies or
// headers are read here, which unstable_cache requires.
async function getRecordByIdUncached(id: number): Promise<RecordDetail | null> {
    const client = await getClient();
    const columns = `r.id, r.record_key, r.artist, r.artist_credit, r.title, r.title_credit,
                     r.matrix_number, r.label_number, r.label, r.country, r.format, r.pressing,
                     r.producer, r.year, r.riddim, r.version, r.genre, r.notes, r.song_origin,
                     r.additions, r.b_side_artist, r.b_side_artist_credit, r.b_side_title,
                     r.b_side_title_credit, r.b_side_matrix_number, r.b_side_label_number`;

    // The catalogue number comes back on this query rather than a second one.
    // It used to be its own lookup from the page, which meant every record view
    // cost TWO round trips to Turso instead of one — on the single most
    // requested route in the site, and the one a distributed scrape walks. A
    // burst of 87k requests across distinct ids (so, all cache misses) is what
    // pushed the database into 429 rate-limiting; halving the queries per view
    // halves what any such burst costs us.
    try {
      const res = await client.execute({
        sql: `SELECT ${columns}, n.number AS catalogue_number
                FROM records r
                LEFT JOIN record_numbers n ON n.record_key = r.record_key
               WHERE r.id = ? LIMIT 1`,
        args: [id],
      });
      if (res.rows.length === 0) return null;
      return res.rows[0] as unknown as RecordDetail;
    } catch {
      // No record_numbers table — a database that has never run an import, or
      // a catalogue restored from a generation built before numbering existed.
      // The record itself must still load, so fall back to the plain query and
      // simply have no number.
      const res = await client.execute({
        sql: `SELECT ${columns} FROM records r WHERE r.id = ? LIMIT 1`,
        args: [id],
      });
      if (res.rows.length === 0) return null;
      return { ...(res.rows[0] as unknown as RecordDetail), catalogue_number: null };
    }
}

/** One record, cached per record.
 *
 * Tagged with THIS record's tag (plus the whole-set tag for imports), never
 * the catalogue-wide one: Next ties a cached page to every tag its data was
 * read under, and the record pages are built from this. Under CATALOGUE_TAG,
 * saving any record invalidated every record page. See RECORD_PAGES_TAG in
 * lib/cacheTags.ts.
 *
 * The cache is created per call because unstable_cache's tags are fixed when
 * it's created, and they have to name the id. The key parts include the id, so
 * each record still gets its own entry.
 *
 * A week, to match the record page: Next serves the SHORTEST revalidate of a
 * page and every cache its render touches. Writes flush it by tag, so
 * freshness never depended on the window. */
export async function getRecordById(id: number): Promise<RecordDetail | null> {
  // "No such record" is never cached. A new record takes the next id up, which
  // a crawler may already have tried, and a remembered miss would hide it.
  // Throwing is how a cached function declines to store its result.
  try {
    return await unstable_cache(
      async () => {
        const record = await getRecordByIdUncached(id);
        if (!record) throw new NoSuchRecord();
        return record;
      },
      ["record-by-id-v5", String(id)],
      { tags: [RECORD_PAGES_TAG, recordTag(id)], revalidate: 604_800 }
    )();
  } catch (err) {
    if (err instanceof NoSuchRecord) return null;
    throw err;
  }
}

class NoSuchRecord extends Error {}

export function hasBSide(r: RecordDetail): boolean {
  return !!(
    r.b_side_artist ||
    r.b_side_artist_credit ||
    r.b_side_title ||
    r.b_side_title_credit ||
    r.b_side_matrix_number ||
    r.b_side_label_number
  );
}
