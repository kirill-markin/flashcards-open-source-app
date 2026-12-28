import { z } from "zod";

export const guestTransferEventSchema = z.strictObject({
  source: z.literal("nibomo.guest"),
  task: z.literal("transfer"),
  version: z.literal(1),
  jobId: z.uuid(),
});

export type GuestTransferEvent = z.infer<typeof guestTransferEventSchema>;
