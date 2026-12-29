/** Jinn-owned stable partner identity; display names and runtime provider IDs are separate. */
export function createPartnerId(): string {
  return `partner-${crypto.randomUUID()}`;
}
