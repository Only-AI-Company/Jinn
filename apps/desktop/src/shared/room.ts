import { z } from "zod";
const id = z.string().min(1).max(256);
const ids = z.array(id).refine((a) => a.length === new Set(a).size);
const group = { ids, bindings: z.array(id), names: z.array(z.string()), defaultId: id };
const targets = { batch: id, targets: ids };
const member = { batch: id, partner: id };
const charter = z.object({ digest: id, text: z.string() }).nullable();
const payload = z.discriminatedUnion("type", [
  z.object({ type: z.literal("open"), thread: id, count: z.number().int().nonnegative() }),
  z.object({ type: z.literal("members"), ...group }),
  z.object({
    type: z.literal("import"),
    source: id,
    role: z.enum(["assistant", "user", "system"]),
    name: z.string(),
    text: z.string(),
    refs: z.array(z.string()),
  }),
  z.object({
    type: z.literal("ask"),
    ...targets,
    text: z.string(),
    anonymous: z.boolean(),
    charter,
    quote: id.optional(),
    original: id.optional(),
  }),
  z.object({ type: z.literal("start"), ...member, binding: id }),
  z.object({
    type: z.literal("result"),
    ...member,
    status: z.enum(["ok", "failed", "cancelled", "interrupted"]),
    text: z.string(),
    cleanup: z.boolean().nullable(),
    cursor: z.object({ session: id, binding: id, through: z.number(), own: ids }).nullable(),
    reason: z.string(),
  }),
  z.object({ type: z.literal("publish"), batch: id, results: ids }),
]);
export const eventSchema = payload.and(
  z.object({ v: z.literal(1), seq: z.number().int().positive(), id, at: z.number() }),
);
export type RoomPayload = z.infer<typeof payload>;
export type RoomEvent = z.infer<typeof eventSchema>;
export type EventOf<T extends RoomEvent["type"]> = Extract<RoomEvent, { type: T }>;
export type Members = Omit<Extract<RoomPayload, { type: "members" }>, "type">;
export const roomRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("load") }),
  ...(["upgrade", "members"] as const).map((action) =>
    z.strictObject({ action: z.literal(action), ids, defaultId: id }),
  ),
  z.strictObject({
    action: z.literal("send"),
    targets: ids,
    text: z.string().trim().min(1).max(20000),
    anonymous: z.boolean(),
    quote: id.optional(),
  }),
  z.strictObject({ action: z.literal("stop"), batch: id, partner: id.optional() }),
  z.strictObject({ action: z.literal("retry"), batch: id, partner: id }),
  z.strictObject({ action: z.literal("preview"), batch: id }),
  z.strictObject({
    action: z.literal("goal"),
    result: id,
    digest: id,
    field: z.enum(["objective", "successCriteria", "boundaries"]),
    append: z.boolean(),
    text: z.string().trim().min(1).max(24000),
  }),
]);
export type RoomRequest = z.infer<typeof roomRequest>;
export interface RoomView {
  events: RoomEvent[];
  options: { id: string; name: string; external: boolean; disabled: string }[];
  preview?: string;
  goal?: { digest: string; title: string; objective: string; successCriteria: string; boundaries: string };
}
