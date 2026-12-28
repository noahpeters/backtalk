// Message sequence is durable even when there was no active outbox subscription.
// Bind the position to one principal, event, callback and canonical filter set.
export const position = (id: string, seq: number) => `v1.${id}.${seq}`;
