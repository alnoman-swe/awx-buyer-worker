/** One JSON line per event. Callers pass ids and counts: never a login, page text or a task. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === 'test') return;
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
