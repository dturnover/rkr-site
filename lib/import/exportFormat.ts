import { PassThrough } from "node:stream";
import ExcelJS from "exceljs";
import { CSV_FIELDS, type FieldRow } from "./importCsv";
import { FIELD_LABELS } from "@/lib/recordValues";

/** Streams an async sequence of catalogue rows into an .xlsx workbook and
 * returns the finished bytes, never holding all rows or cells in memory at
 * once. The importer skips the header row and reads columns by position, so
 * keeping CSV_FIELDS order is what makes the file re-importable. */
export async function writeRowsToXlsx(rows: AsyncIterable<FieldRow>): Promise<ArrayBuffer> {
  const passthrough = new PassThrough();
  const chunks: Buffer[] = [];
  passthrough.on("data", (c: Buffer) => chunks.push(c));
  const finished = new Promise<void>((resolve, reject) => {
    passthrough.on("end", resolve);
    passthrough.on("error", reject);
  });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: passthrough });
  const sheet = workbook.addWorksheet("RKR");
  sheet.addRow(CSV_FIELDS.map((f) => FIELD_LABELS[f])).commit();

  for await (const row of rows) {
    sheet.addRow(CSV_FIELDS.map((f) => row[f] ?? null)).commit();
  }

  sheet.commit();
  await workbook.commit();
  await finished;
  // Copy into a plain ArrayBuffer — an unambiguous Response body across the
  // Node/DOM typings (a Node Buffer / Uint8Array<ArrayBufferLike> is not).
  const joined = Buffer.concat(chunks);
  const ab = new ArrayBuffer(joined.byteLength);
  new Uint8Array(ab).set(joined);
  return ab;
}
