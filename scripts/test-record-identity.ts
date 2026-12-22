/**
 * A record keeps ONE identity through edits and uploads.
 *
 * Overrides, tombstones, history and the RKR number are all filed under a
 * record's key, and the key is built from its content — so correcting a matrix
 * number must not make the site treat it as a different record. Runs the real
 * path end to end: import a spreadsheet, edit on the site, upload again.
 *
 *   npm run test:record-identity
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rkr-identity-"));
process.env.DATABASE_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;

let passed = 0;
let failed = 0;
function check(name: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
}

async function main(): Promise<void> {
  const { getClient } = await import("../lib/db/client");
  const { CSV_FIELDS } = await import("../lib/import/importCsv");
  const { importAndSwap } = await import("../lib/import/atomicSwap");
  const { importDiff } = await import("../lib/import/diffImport");
  const overlay = await import("../lib/editor/overlay");
  const { getRecordIdByNumberUncached } = await import("../lib/recordNumbers");
  const client = await getClient();
  const editor = { uid: 1, name: "Tester" };

  type Row = Partial<Record<(typeof CSV_FIELDS)[number], string>>;
  const csv = (rows: Row[]) =>
    Buffer.from(
      [CSV_FIELDS.join(","), ...rows.map((r) => CSV_FIELDS.map((f) => `"${r[f] ?? ""}"`).join(","))].join("\n")
    );
  const find = async (title: string) =>
    (
      await client.execute({
        sql: `SELECT r.*, n.number FROM records r LEFT JOIN record_numbers n ON n.record_key = r.record_key
               WHERE r.title = ? ORDER BY r.id`,
        args: [title],
      })
    ).rows as unknown as (Record<string, string | null> & { id: number; number: number | null })[];

  const base: Row[] = [
    { artist: "Barrington Levy", title: "Deep In The Dark", matrix_number: "M1", year: "1981", producer: "Junjo" },
    { artist: "Alton Ellis", title: "Girl I've Got A Date", label_number: "TI 1", year: "1966" },
    { artist: "Ken Boothe", title: "Everything I Own", matrix_number: "K1", year: "1974" },
    { artist: "Untouched", title: "Untouched", matrix_number: "U1" },
  ];
  await importAndSwap(csv(base));

  // ── Two edits to a base record, the first changing its matrix number ──
  let [r] = await find("Deep In The Dark");
  const id = Number(r.id);
  const number = r.number;
  await overlay.applyFieldEdits(id, { matrix_number: "M2" }, editor);
  await overlay.applyFieldEdits(id, { producer: "Henry Junjo Lawes" }, editor);
  [r] = await find("Deep In The Dark");
  check("keeps its RKR number after a second edit", r.number, number);
  check("its RKR link still opens it", await getRecordIdByNumberUncached(number!), id);

  await importDiff(csv(base));
  [r] = await find("Deep In The Dark");
  check("both corrections survive the next upload", [r.matrix_number, r.producer], ["M2", "Henry Junjo Lawes"]);
  check("same number after the upload", r.number, number);

  // ── The compiler then makes the same matrix correction in his file ──
  const adopted = base.map((b) => (b.matrix_number === "M1" ? { ...b, matrix_number: "M2" } : b));
  await importDiff(csv(adopted));
  [r] = await find("Deep In The Dark");
  check("other corrections survive him adopting the matrix number", r.producer, "Henry Junjo Lawes");
  check("same number once he adopts it", r.number, number);
  await overlay.applyFieldEdits(Number(r.id), { year: "1982" }, editor);
  await importDiff(csv(adopted));
  [r] = await find("Deep In The Dark");
  check("an edit made after that survives too", [r.year, r.producer, r.number], ["1982", "Henry Junjo Lawes", number]);

  // ── Removing an override on a record whose key field was edited ──
  const [alton] = await find("Girl I've Got A Date");
  const altonKey = String(alton.record_key);
  await overlay.applyFieldEdits(Number(alton.id), { artist: "Alton Ellis & The Flames" }, editor);
  const removed = await overlay.removeFieldEdit(altonKey, "artist");
  check("removing the override reverts the live record", [removed.recordId, (await find("Girl I've Got A Date"))[0].artist], [Number(alton.id), "Alton Ellis"]);

  // ── Deleting a record after its matrix number was corrected ──
  const [ken] = await find("Everything I Own");
  await overlay.applyFieldEdits(Number(ken.id), { matrix_number: "K2" }, editor);
  await overlay.deleteRecord(Number(ken.id), editor);
  await importDiff(csv(adopted));
  check("a deleted record stays deleted after an upload", (await find("Everything I Own")).length, 0);

  // ── The same, for a record an editor added on the site ──
  const added = await overlay.createRecord({ artist: "New", title: "Site Only", matrix_number: "S1" }, editor);
  const addedNumber = (await find("Site Only"))[0].number;
  await overlay.applyFieldEdits(added, { matrix_number: "S2" }, editor);
  await overlay.applyFieldEdits(added, { year: "1970" }, editor);
  await importDiff(csv(adopted));
  const siteOnly = await find("Site Only");
  check(
    "an added record keeps every edit and its number",
    siteOnly.map((s) => [s.matrix_number, s.year, s.number]),
    [["S2", "1970", addedNumber]]
  );
  await importDiff(csv([...adopted, { artist: "New", title: "Site Only", matrix_number: "S2", year: "1970" }]));
  check("not duplicated once he adds it to his file", (await find("Site Only")).length, 1);

  // ── Repairing a record the old code had already split ──
  // What it left behind: the row re-pinned to the corrected key, the second
  // edit filed there, and perhaps a second number from "Assign missing numbers".
  const file2: Row[] = [
    { artist: "Split", title: "Split Record", matrix_number: "P1", producer: "Old" },
    { artist: "Other", title: "Other Record", matrix_number: "Q1", producer: "Old" },
    { artist: "Neighbour", title: "Neighbour", matrix_number: "Q2" },
    { artist: "Third", title: "Third", matrix_number: "T1" },
  ];
  await importDiff(csv(file2));
  const { assignMissingRecordNumbers } = await import("../lib/recordNumbers");
  const { reattachSplitEdits } = await import("../lib/editor/identity");
  const breakIt = async (title: string, to: string) => {
    const [row] = await find(title);
    await overlay.applyFieldEdits(Number(row.id), { matrix_number: to.slice(3).toUpperCase() }, editor);
    await client.execute({ sql: `UPDATE records SET record_key = ? WHERE id = ?`, args: [to, row.id] });
    await overlay.applyFieldEdits(Number(row.id), { producer: "Corrected" }, editor);
    return { id: Number(row.id), number: row.number };
  };
  const split = await breakIt("Split Record", "mx:p2");
  check("(set up: the split record has lost its number)", (await find("Split Record"))[0].number, null);
  await assignMissingRecordNumbers();
  check("the repair finds exactly that record", await reattachSplitEdits(), [split.id]);
  check("it gets its original number back", (await find("Split Record"))[0].number, split.number);
  check("running it again changes nothing", await reattachSplitEdits(), []);
  await importDiff(csv(file2));
  const [fixed] = await find("Split Record");
  check("and both corrections survive the upload", [fixed.matrix_number, fixed.producer, fixed.number], ["P2", "Corrected", split.number]);

  // ── Never merging two genuinely different records ──
  await breakIt("Other Record", "mx:q2");
  check("left alone when another record really has that key", await reattachSplitEdits(), []);
  const [neighbour] = await find("Neighbour");
  await importDiff(csv(file2));
  check("the neighbour keeps its own number", (await find("Neighbour"))[0].number, neighbour.number);
  check("and its own details", (await find("Neighbour"))[0].producer, null);

  // Corrected to T2 on the site; his file then has the old T1 AND a new T2.
  const [third] = await find("Third");
  await overlay.applyFieldEdits(Number(third.id), { matrix_number: "T2", producer: "Third's" }, editor);
  await importDiff(csv([...file2, { artist: "Fourth", title: "Fourth", matrix_number: "T2" }]));
  const [t3] = await find("Third");
  const [t4] = await find("Fourth");
  check("a new record that shares the corrected number stays separate", [t3.number, t4.producer, t4.number !== t3.number && t4.number != null], [third.number, null, true]);
}

main()
  .catch((err) => {
    failed++;
    console.error(err);
  })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
