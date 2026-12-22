/**
 * Sorting a broad keyword search. Every matching row id used to be passed to
 * SQLite as its own bound variable, so a word matching more than 32,766
 * records crashed the page the moment a column header was clicked.
 *
 *   npm run test:keyword-sort
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rkr-kwsort-"));
process.env.DATABASE_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${ok ? "" : ` — ${detail}`}`);
}

async function main(): Promise<void> {
  const { CSV_FIELDS } = await import("../lib/import/importCsv");
  const { importAndSwap } = await import("../lib/import/atomicSwap");
  const { keywordSearchUncached } = await import("../lib/queries/search");
  const lines = [CSV_FIELDS.join(",")];
  for (let i = 0; i < 40_000; i++) {
    const row: Record<string, string> = {
      artist: `Artist ${String(99_999 - i)}`,
      title: i < 7_000 ? `Roots Song ${i}` : `Song ${i}`,
      label: "Jamrock",
      matrix_number: `X ${i}`,
    };
    lines.push(CSV_FIELDS.map((f) => row[f] ?? "").join(","));
  }
  await importAndSwap(Buffer.from(lines.join("\n")));

  const broad = await keywordSearchUncached("jamrock", { sort: "year", dir: "asc" }).catch((e: Error) => e);
  check(
    "a word matching 40,000 records can be sorted without crashing",
    !(broad instanceof Error) && broad.rows.length === 100 && broad.total === 40_000,
    broad instanceof Error ? broad.message.slice(0, 120) : `${broad.rows.length} rows, total ${broad.total}`
  );
  const mid = await keywordSearchUncached("roots song", { sort: "artist", dir: "asc" });
  check("7,000 matches: all counted, not cut at 5,000", mid.total === 7_000, `total ${mid.total}`);
  check("and really sorted", mid.rows[0]?.artist === "Artist 93000", String(mid.rows[0]?.artist));
}

main()
  .catch((err) => {
    failed++;
    console.error(err);
  })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(failed ? `\n${failed} failed` : "\nall passed, 0 failed");
    process.exit(failed ? 1 : 0);
  });
