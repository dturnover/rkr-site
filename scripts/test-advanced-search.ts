/**
 * Fixture tests for Advanced Search's Artist Credit field and "Exact words"
 * option (lib/queries/search.ts: creditCondition, wordCondition).
 *
 *   npm run test:advanced-search
 *
 * Both came from a user: "Seems that 'Artist Credit' is not a search field: I
 * think it should be! Could you have an 'Exact words' option, as some searches
 * bring back so much stuff…" The cases pin down that exact words cuts the
 * in-word matches ("Love" → "Lovers", "Beloved") and nothing else, and that
 * the credit is found on either side of the record.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DB = path.join(os.tmpdir(), `rkr-advsearch-test-${process.pid}.db`);
process.env.DATABASE_PATH = DB;
delete process.env.TURSO_DATABASE_URL;
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(DB + suffix, { force: true });

type Row = Partial<Record<string, string>>;
const ROWS: Row[] = [
  { artist: "Alton Ellis", artist_credit: "Alton Ellis & The Flames", title: "Love Me Forever", country: "JA" },
  { artist: "Dennis Brown", title: "Lovers Rock", country: "UK" },
  { artist: "John Holt", title: "Beloved", country: "JA" },
  { artist: "Gregory Isaacs", artist_credit: "Gregory Isaacs With Soul Syndicate", title: "Love, Peace & Unity", country: "JA" },
  { artist: "Ken Boothe", title: "Don't Love Me", b_side_artist: "The Flames", b_side_artist_credit: "Flames  Band", b_side_title: "Version", country: "JA" },
  { artist: "Rasta Man", title: "Grass 100% Love", country: "JA" },
];

async function main() {
  const { CSV_FIELDS } = await import("../lib/import/importCsv");
  const { importAndSwap } = await import("../lib/import/atomicSwap");
  const { advancedSearchUncached } = await import("../lib/queries/search");

  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const csv = [CSV_FIELDS.join(","), ...ROWS.map((r, i) =>
    CSV_FIELDS.map((f) => esc(f === "matrix_number" ? `MX ${i + 1}` : (r[f] ?? ""))).join(",")
  )].join("\n");
  await importAndSwap(Buffer.from(csv));

  let passed = 0;
  let failed = 0;
  const titles = async (fields: Record<string, string>, exact = false) =>
    (await advancedSearchUncached(fields, { exact })).rows.map((r) => r.title).sort();
  const check = async (label: string, fields: Record<string, string>, exact: boolean, want: string[]) => {
    const got = await titles(fields, exact);
    const ok = JSON.stringify(got) === JSON.stringify([...want].sort());
    if (ok) { passed++; console.log(`  PASS  ${label}`); }
    else { failed++; console.log(`  FAIL  ${label}\n          got  ${JSON.stringify(got)}\n          want ${JSON.stringify(want)}`); }
  };

  console.log("\nExact words");
  await check("without it, a term matches inside longer words", { title: "love" }, false,
    ["Love Me Forever", "Lovers Rock", "Beloved", "Love, Peace & Unity", "Don't Love Me", "Grass 100% Love"]);
  await check("with it, only whole words", { title: "love" }, true,
    ["Love Me Forever", "Love, Peace & Unity", "Don't Love Me", "Grass 100% Love"]);
  await check("punctuation next to the word counts as a boundary", { title: "peace" }, true,
    ["Love, Peace & Unity"]);
  await check("so does the end of the field", { title: "unity" }, true, ["Love, Peace & Unity"]);
  await check("an apostrophe is part of the word", { title: "don" }, true, []);
  await check("…so the whole word is found", { title: "don't" }, true, ["Don't Love Me"]);
  await check("several words, as typed", { title: "love me" }, true, ["Love Me Forever", "Don't Love Me"]);
  await check("a word fragment finds nothing", { artist: "ras" }, true, []);
  await check("but finds it without exact words", { artist: "ras" }, false, ["Grass 100% Love"]);
  await check("combines with other fields", { title: "love", country: "ja" }, true,
    ["Love Me Forever", "Love, Peace & Unity", "Don't Love Me", "Grass 100% Love"]);
  await check("LIKE wildcards in the term are literal", { title: "100%" }, true, ["Grass 100% Love"]);
  await check("…and don't match anything else", { title: "1_0" }, true, []);
  await check("GLOB wildcards in the term are literal", { title: "lov*" }, true, []);
  await check("…as is a bracket", { title: "[lo" }, true, []);

  console.log("\nArtist Credit");
  await check("finds the A-side credit", { artistCredit: "soul syndicate" }, false, ["Love, Peace & Unity"]);
  await check("the last word may be partial", { artistCredit: "alton ell" }, false, ["Love Me Forever"]);
  await check("finds the B-side credit too", { artistCredit: "flames" }, false,
    ["Love Me Forever", "Don't Love Me"]);
  await check("exact words: whole words only, both sides", { artistCredit: "flames" }, true,
    ["Love Me Forever", "Don't Love Me"]);
  await check("exact words: a fragment finds nothing", { artistCredit: "flam" }, true, []);
  await check("not the filing name: artist with no credit isn't matched", { artistCredit: "dennis" }, false, []);
  await check("combines with other fields", { artistCredit: "isaacs", title: "love" }, true, ["Love, Peace & Unity"]);
  await check("FTS syntax in the term is searched literally", { artistCredit: 'AND " OR * NEAR(' }, false, []);

  fs.rmSync(DB, { force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
