// What an edit form sends: only what the user changed. The server asks for the second factor when a
// guarded field is present at all, so an untouched one must not ride along with a rename or a stop.

/** A comparable form of a body value. Lists are selections here, so their order does not count. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (typeof value === 'object' && value !== null)
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? '';
}

/** The fields of `body` that differ from `loaded`, the body of the untouched form. */
export function changedFields(body: object, loaded: object): Record<string, unknown> {
  const before = loaded as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(body).filter(([name, value]) => value !== undefined && canonical(value) !== canonical(before[name])),
  );
}
