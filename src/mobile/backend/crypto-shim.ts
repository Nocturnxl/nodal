/** Stands in for `node:crypto` in the Android build: the shared code only needs random IDs. */
export function randomUUID(): string {
  return crypto.randomUUID();
}
