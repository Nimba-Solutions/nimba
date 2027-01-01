/** The rows of a CSV file as lists of values. A quoted value can hold commas, line breaks and doubled quotes. */
export function readCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  for (const [, quoted, plain, end] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g)) {
    row.push(quoted?.replaceAll('""', '"') ?? plain ?? '')
    if (end === ',') continue
    if (row.length > 1 || row[0]) rows.push(row)
    row = []
  }
  return rows
}

/** Rows as CSV, with every value in quotes. */
export const writeCsv = (rows: readonly (readonly string[])[]) =>
  rows.map(row => `${row.map(value => `"${value.replaceAll('"', '""')}"`).join(',')}\r\n`).join('')
