const day = 86_400_000

/** The days from one date to another, both as YYYY-MM-DD. */
export const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / day

/** Move a Salesforce date, or the date of a Salesforce date and time, by whole days. */
export const addDays = (value: string, days: number) =>
  new Date(Date.parse(value.slice(0, 10)) + days * day).toISOString().slice(0, 10) + value.slice(10)

/** Today where the user is. */
export function today(): string {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-')
}

export const isDate = (type: string) => type === 'date' || type === 'datetime'
