import { first, type RawSearchParams } from "@/lib/searchParamsUtil";

export const PAGE_SIZE = 100;

export type SortKey =
  | "artist"
  | "title"
  | "label"
  | "label_number"
  | "matrix_number"
  | "country"
  | "year"
  | "format"
  | "riddim"
  | "producer";

const SORT_COLUMNS: Record<SortKey, string> = {
  artist: "artist_norm",
  title: "title",
  label: "label_norm",
  label_number: "label_number",
  matrix_number: "matrix_number",
  country: "country_norm",
  year: "year_sort",
  format: "format_norm",
  riddim: "riddim_norm",
  producer: "producer_norm",
};

export function isSortKey(value: string | undefined | null): value is SortKey {
  return !!value && Object.prototype.hasOwnProperty.call(SORT_COLUMNS, value);
}

// Deep pagination is served with LIMIT/OFFSET, and SQLite has to walk every
// skipped row — so `?page=99999999` is a cheap request that forces an expensive
// scan (and no real page is ever that deep: 135k rows / 100 per page ≈ 1,356).
// Clamp it so a crafted page number can't be used as a cost amplifier.
const MAX_PAGE = 10_000;

export function parsePage(value: string | undefined | null): number {
  const n = parseInt(value ?? "1", 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_PAGE);
}

/** The sort, direction and page of a results list, from its URL.
 *
 * Anything unrecognised becomes the default. These are part of the query
 * caches' keys, so passing junk through let `?sort=x1`, `?sort=x2`… each miss
 * the cache and re-run the same search. */
export function parseListView(sp: RawSearchParams): { sort: string; dir: "asc" | "desc"; page: number } {
  const sort = first(sp.sort);
  return {
    sort: isSortKey(sort) ? sort : "",
    dir: first(sp.dir) === "desc" ? "desc" : "asc",
    page: parsePage(first(sp.page)),
  };
}

export interface RecordListRow {
  id: number;
  artist: string | null;
  artist_credit: string | null;
  title: string | null;
  title_credit: string | null;
  label: string | null;
  label_number: string | null;
  matrix_number: string | null;
  country: string | null;
  year: string | null;
  format: string | null;
  riddim: string | null;
  producer: string | null;
}

export const RESULT_COLUMNS = `
  id, artist, artist_credit, title, title_credit, label, label_number,
  matrix_number, country, year, format, riddim, producer
`;

// A default (unrequested) sort should still feel expected — alphabetical by
// artist, the way a physical discography is browsed — but sorting forces a
// full temp-B-tree of the entire filtered result set before the first page
// can return (confirmed by testing: ~46s for a 70k-row facet value like
// country=JA). That cost scales with the *result* size, not the table size,
// so it's cheap for a typical search or browse result (a few thousand rows
// at most) and only a problem for a handful of very large facet values.
// Below this threshold, default to alphabetical; at or above it, fall back
// to id order (already index-satisfied, no sort step needed) to keep those
// pages fast. Callers that don't know their result count yet (total
// omitted) get the safe (id) behavior.
export const ALPHA_SORT_THRESHOLD = 5000;

// `prefix` qualifies the sort columns with a table alias (e.g. "r."). It is
// REQUIRED wherever the query joins records against one of the FTS tables:
// records_catalog_fts indexes columns with the same names as the records
// table (title, label_number, matrix_number...), so an unqualified
// `ORDER BY matrix_number` is genuinely ambiguous and SQLite rejects the whole
// statement ("ambiguous column name: matrix_number"). That surfaced as a
// reported bug — a label search returned results, then sorting by Matrix No.
// showed none, because the error was being caught and turned into an empty
// result set. Sorting by artist/year never broke, since those map to
// artist_norm/year_sort, which the FTS table has no column for.
// An explicit column sort on a large result set is the most expensive query
// the site can be asked for: the sort column is unindexed, so the database
// reads and orders every matching row — tens of thousands of them — and the
// answer cannot be reused because the URL carries the sort, the direction and
// the page. Every sortable header multiplies the number of such URLs on offer.
//
// Above this many rows the sort is refused and the default indexed order is
// used instead. That is not much of a loss: sorting 20,000 records leaves 200
// pages to page through, so nobody is finding anything that way. It is the
// only protection that holds against a caller who ignores robots.txt, since it
// caps what the database can be made to do rather than who may ask.
export const MAX_SORTABLE_ROWS = 20_000;

export function buildOrderClause(
  sort: string | undefined,
  dir: string | undefined,
  total?: number,
  prefix = ""
) {
  // Too large to sort: fall through to the default indexed order below.
  const tooLargeToSort = total !== undefined && total > MAX_SORTABLE_ROWS;
  if (!isSortKey(sort ?? "") || tooLargeToSort) {
    if (total !== undefined && total <= ALPHA_SORT_THRESHOLD) {
      return {
        sortKey: "artist" as const,
        direction: "ASC" as const,
        sortRefused: tooLargeToSort,
        clause: `ORDER BY (${prefix}artist_norm IS NULL) ASC, ${prefix}artist_norm ASC`,
      };
    }
    return {
      sortKey: "id" as const,
      direction: "ASC" as const,
      sortRefused: tooLargeToSort,
      clause: `ORDER BY ${prefix}id ASC`,
    };
  }
  const sortKey = sort as SortKey;
  const direction = dir === "desc" ? "DESC" : "ASC";
  const column = `${prefix}${SORT_COLUMNS[sortKey]}`;
  // NULLs last regardless of direction, so blank fields don't dominate either end.
  return {
    sortKey,
    direction: direction as "ASC" | "DESC",
    sortRefused: false,
    clause: `ORDER BY (${column} IS NULL) ASC, ${column} ${direction}`,
  };
}
