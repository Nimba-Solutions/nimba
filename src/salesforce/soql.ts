const escapes: Record<string, string> = { '\\': '\\\\', "'": "\\'", '\n': '\\n', '\r': '\\r', '\t': '\\t' }

/** Text as a quoted SOQL string. */
export const quote = (text: string) => `'${text.replace(/[\\'\n\r\t]/g, character => escapes[character]!)}'`
export const quoteAll = (values: readonly string[]) => values.map(quote).join(', ')
