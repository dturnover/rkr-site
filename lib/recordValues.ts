// How a catalogue value is cleaned and derived. Shared by the importer and the
// on-site editor, which must agree exactly: a row written by one is compared
// field by field against a row written by the other on every upload.

export function nullIfBlank(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

/** The first plausible four-digit year in a free-text year ("c. 1968?"). */
export function deriveYearSort(year: string | null | undefined): number | null {
  const n = Number(year?.match(/\d{4}/)?.[0]);
  return n >= 1850 && n <= 2100 ? n : null;
}

/** The catalogue columns as people read them: the spreadsheet export's headings,
 * and how the admin pages name a field. */
export const FIELD_LABELS: Record<string, string> = {
  artist: "Artist",
  artist_credit: "Artist Credit",
  title: "Title",
  title_credit: "Title Credit",
  matrix_number: "Matrix No.",
  label_number: "Label No.",
  label: "Label",
  country: "Country",
  format: "Format",
  pressing: "Issue Notes",
  producer: "Producer",
  year: "Year",
  riddim: "Riddim",
  version: "Version",
  b_side_artist: "B-Side Artist",
  b_side_artist_credit: "B-Side Artist Credit",
  b_side_title: "B-Side Title",
  b_side_title_credit: "B-Side Title Credit",
  b_side_matrix_number: "B-Side Matrix No.",
  b_side_label_number: "B-Side Label No.",
  song_origin: "Song Origin",
  notes: "Notes",
  genre: "Genre",
  additions: "Additions",
};
