import { unstable_cache } from "next/cache";
import { getClient } from "@/lib/db/client";
import { CATALOGUE_TAG, FACET_TAG } from "@/lib/cacheTags";
import { FACETS, type FacetSlug } from "@/lib/facetConfig";
import { isUncertainValue } from "@/lib/dataQuality";
import {
  PAGE_SIZE,
  RESULT_COLUMNS,
  buildOrderClause,
  type RecordListRow,
} from "./shared";

export interface FacetIndexEntry {
  value: string; // used in the URL, already encodeURIComponent-safe raw string
  label: string; // human-displayed representative value
  count: number;
}

const UNKNOWN_VALUE = "__unknown__";

/** The "#" bucket on alpha facet indexes: every value that doesn't start
 * with a-z (digits, punctuation), plus the Unknown (NULL) entry. */
const HASH_LETTER = "#";

export function isValidLetter(value: string | undefined | null): value is string {
  return !!value && (value === HASH_LETTER || /^[a-z]$/.test(value));
}

/** Lists one letter's worth of an alphabetical facet index, the whole index
 * for numeric facets (years — a few hundred values at most), or the whole
 * index for alpha facets flagged `singlePage` (country, format, genre — a
 * naturally small, bounded taxonomy; see FacetDef in lib/facetConfig.ts).
 *
 * Large alpha facets (artist, label, producer, riddim, origin) are
 * letter-scoped for a reason worth keeping: listing ALL distinct values
 * meant a GROUP BY over every row plus a ~19k-item HTML page for artists —
 * measured at up to 18s on the live Turso database before a visitor saw
 * anything. One letter is an index range-scan (`>= 'b' AND < 'c'` —
 * deliberately not `LIKE 'b%'`, which SQLite refuses to serve from a
 * standard index and turns into a full scan, confirmed by testing: 52s vs
 * 276ms for the same rows).
 */
// Cached, and the index queries are heavy: a GROUP BY over every row for the
// single-page facets (countries, years, formats, genres), one letter's range
// for the rest. Tagged FACET_TAG, not CATALOGUE_TAG, so a correction that
// doesn't touch a browse-category field — a matrix number, a title, a note —
// no longer throws every one of these away (see lib/cacheTags.ts). A save that
// does change a category, any create or delete, and any import still flush it
// at once; the week is only the backstop. (It was an hour, which re-ran these
// full-table counts up to 24 times a day with nothing changed.)
export const getFacetIndex = unstable_cache(
  getFacetIndexUncached,
  ["facet-index"],
  { tags: [FACET_TAG], revalidate: 604_800 },
);

async function getFacetIndexUncached(
  slug: FacetSlug,
  letter?: string
): Promise<FacetIndexEntry[]> {
  const facet = FACETS[slug];
  const client = await getClient();
  const wantsEverything = facet.sortMode === "numeric" || facet.singlePage;

  let where: string;
  let args: string[] = [];
  if (wantsEverything) {
    where = `${facet.column} IS NOT NULL`;
  } else if (letter === HASH_LETTER) {
    // Everything outside a-z. '{' is the character immediately after 'z',
    // so `>= '{'` catches values starting past the alphabet.
    where = `${facet.column} IS NOT NULL AND (${facet.column} < 'a' OR ${facet.column} >= '{')`;
  } else {
    const l = isValidLetter(letter) ? letter : "a";
    where = `${facet.column} >= ? AND ${facet.column} < ?`;
    args = [l, String.fromCharCode(l.charCodeAt(0) + 1)];
  }

  const known = await client.execute({
    sql: `SELECT ${facet.column} AS value, ${facet.displayColumn} AS label, COUNT(*) AS count
          FROM records
          WHERE ${where}
          GROUP BY ${facet.column}
          ORDER BY ${facet.sortMode === "numeric" ? "value" : "value COLLATE NOCASE"} ASC`,
    args,
  });

  const entries: FacetIndexEntry[] = known.rows
    .map((r) => ({
      value: String(r.value),
      label: String(r.label ?? r.value),
      count: Number(r.count),
    }))
    // A curator's editorial flag ("dubious entry") occasionally sits in a
    // field instead of a real value (see lib/dataQuality.ts) — fine to
    // browse to on the one record it actually belongs to, but it isn't a
    // real category and shouldn't clutter this index as its own bucket.
    .filter((e) => !isUncertainValue(e.value));

  // Records with no value at all ("Unknown") live in the "#" bucket for
  // letter-paginated facets, and are always appended when everything's
  // already being listed on one page.
  if (wantsEverything || letter === HASH_LETTER) {
    const unknownCount = await client.execute(
      `SELECT COUNT(*) AS count FROM records WHERE ${facet.column} IS NULL`
    );
    const uc = Number(unknownCount.rows[0]?.count ?? 0);
    if (uc > 0) {
      entries.push({ value: UNKNOWN_VALUE, label: "Unknown", count: uc });
    }
  }

  return entries;
}

// Cached: a facet value page (e.g. all records on one label) is a heavy scan;
// cache it, keyed by value + sort/dir/page. Flushed on every write
// (CATALOGUE_TAG), so the week is only a backstop, not what keeps it fresh.
export const getFacetValueRows = unstable_cache(
  getFacetValueRowsUncached,
  ["facet-value-rows"],
  { tags: [CATALOGUE_TAG], revalidate: 604_800 },
);

/** How many records carry one facet value — cached on (facet, value) ALONE.
 *
 * This used to be computed inside getFacetValueRows, whose cache key includes
 * sort, direction and page. So the count was cached once per PAGE: walking the
 * ~700 pages of a large country re-counted its ~70k rows 700 times over — tens
 * of millions of rows read to print the same total at the top of every page.
 * The number doesn't depend on which page you're on, so neither does its
 * cache entry. */
const getFacetValueTotal = unstable_cache(
  async (slug: FacetSlug, value: string): Promise<number> => {
    const facet = FACETS[slug];
    const client = await getClient();
    const res =
      value === UNKNOWN_VALUE
        ? await client.execute(`SELECT COUNT(*) AS c FROM records WHERE ${facet.column} IS NULL`)
        : await client.execute({
            sql: `SELECT COUNT(*) AS c FROM records WHERE ${facet.column} = ?`,
            args: [value],
          });
    return Number(res.rows[0]?.c ?? 0);
  },
  ["facet-value-total"],
  // FACET_TAG for the same reason as getFacetIndex: a count can only move when
  // a category field changes or a record is added or removed.
  { tags: [FACET_TAG], revalidate: 604_800 },
);

async function getFacetValueRowsUncached(
  slug: FacetSlug,
  value: string,
  opts: { sort?: string; dir?: string; page?: number }
): Promise<{ rows: RecordListRow[]; total: number; label: string }> {
  const facet = FACETS[slug];
  const client = await getClient();
  const page = opts.page ?? 1;

  const whereClause =
    value === UNKNOWN_VALUE ? `${facet.column} IS NULL` : `${facet.column} = ?`;
  const args = value === UNKNOWN_VALUE ? [] : [value];

  const total = await getFacetValueTotal(slug, value);
  const { clause } = buildOrderClause(opts.sort, opts.dir, total);

  // Clamp to the last page that actually holds rows. Without this a request
  // for page 9,000 of a 700-page facet still made the database walk the whole
  // offset to return nothing — a free way to make it do maximum work.
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(page, lastPage);

  const rowsRes = await client.execute({
    sql: `SELECT ${RESULT_COLUMNS} FROM records WHERE ${whereClause} ${clause} LIMIT ? OFFSET ?`,
    args: [...args, PAGE_SIZE, (safePage - 1) * PAGE_SIZE],
  });

  let label = value === UNKNOWN_VALUE ? "Unknown" : value;
  if (value !== UNKNOWN_VALUE && rowsRes.rows[0]) {
    label = String((rowsRes.rows[0] as unknown as RecordListRow)[facet.displayColumn as keyof RecordListRow] ?? value);
  } else if (value !== UNKNOWN_VALUE) {
    const labelRes = await client.execute({
      sql: `SELECT ${facet.displayColumn} AS label FROM records WHERE ${whereClause} LIMIT 1`,
      args,
    });
    label = String(labelRes.rows[0]?.label ?? value);
  }

  return { rows: rowsRes.rows as unknown as RecordListRow[], total, label };
}
