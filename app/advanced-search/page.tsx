import AdvancedSearchForm from "@/components/AdvancedSearchForm";
import ResultsTable from "@/components/ResultsTable";
import {
  SEARCH_FIELD_LABELS,
  advancedSearch,
  hasAnyField,
  type AdvancedSearchFields,
} from "@/lib/queries/search";
import { parseListView } from "@/lib/queries/shared";
import { toURLSearchParams, first, type RawSearchParams } from "@/lib/searchParamsUtil";
import { reorderedViewMetadata } from "@/lib/reorderedView";
import { allowSearch } from "@/lib/searchThrottle";
import { checkCrawlGuard, RESULTS_PAGE_WEIGHT } from "@/lib/crawlGuard";
import { CrawlBlocked, CrawlWarning } from "@/components/CrawlNotice";

// Headroom for a slow database; searches normally take well under a second.
export const maxDuration = 300;

const FIELD_NAMES = Object.keys(SEARCH_FIELD_LABELS) as (keyof AdvancedSearchFields)[];

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  return reorderedViewMetadata(await searchParams, "/advanced-search");
}

export default async function AdvancedSearchPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  const sp = await searchParams;
  const { sort, dir, page } = parseListView(sp);
  // "Exact words" — whole-word matching (see wordCondition in search.ts).
  const exact = first(sp.exact) === "1";

  const fields: AdvancedSearchFields = {};
  const formValues: Record<string, string | undefined> = {};
  for (const name of FIELD_NAMES) {
    const v = first(sp[name]);
    if (v) fields[name] = v;
    formValues[name] = v;
  }

  const hasQuery = hasAnyField(fields);
  // A GET form submits every named field in the query string, even ones
  // left blank — so "no params at all" (a fresh page load) and "submitted
  // with every field empty" both need distinguishing from hasQuery to know
  // which message (if any) to show. Previously a blank submit silently
  // reloaded the empty form with no feedback at all — confirmed by testing
  // — leaving no indication of whether the click even registered, unlike
  // the header keyword search, which already prompts "Enter a search term
  // above" for the equivalent case.
  const wasSubmitted = FIELD_NAMES.some((name) => sp[name] !== undefined);

  // Same per-IP throttle as /search. This path runs the identical (potentially
  // multi-second) query under a 300s budget, so leaving it unthrottled let one
  // source tie up long-running functions with cache-missing queries.
  const throttled = hasQuery && !(await allowSearch());

  // And the same cap on how much of the catalogue one source can page through.
  // It was missing here, so /advanced-search was the unguarded way to take it.
  const guard = hasQuery && !throttled
    ? await checkCrawlGuard({ weight: RESULTS_PAGE_WEIGHT })
    : null;
  if (guard?.action === "block") {
    return <CrawlBlocked retryAfterMinutes={guard.retryAfterMinutes} />;
  }

  const { rows, total } = hasQuery && !throttled
    ? await advancedSearch(fields, { sort, dir, page, exact })
    : { rows: [], total: 0 };

  return (
    <div>
      {guard?.action === "warn" && <CrawlWarning />}
      <div className="max-w-3xl mx-auto">
        <h1 className="font-display text-3xl text-ink mb-1 text-center">Advanced Search</h1>
        <p className="font-body text-ink-soft mb-6 text-center">
          Combine any of the fields below &mdash; all filled fields must match.
        </p>
        <AdvancedSearchForm values={formValues} exact={exact} />
      </div>

      {!hasQuery && wasSubmitted && (
        <p className="font-body text-ink-soft mt-8 text-center italic">
          Enter at least one field above to search.
        </p>
      )}

      {throttled && (
        <p className="font-body text-ink-soft mt-8 text-center">
          You&rsquo;re searching very quickly &mdash; please wait a moment and try again.
        </p>
      )}

      {hasQuery && !throttled && (
        <div className="mt-8">
          <p className="font-body text-ink-soft mb-3">
            {total.toLocaleString()} result{total === 1 ? "" : "s"}
          </p>
          <ResultsTable
            rows={rows}
            total={total}
            page={page}
            sort={sort}
            dir={dir}
            searchParams={toURLSearchParams(sp)}
            emptyMessage="No tracks matched those filters."
          />
        </div>
      )}
    </div>
  );
}
