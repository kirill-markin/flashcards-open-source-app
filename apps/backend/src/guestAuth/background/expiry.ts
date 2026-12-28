import { unsafeTransactionWithDeadline } from "../../database/unsafe";

const expiryBatchSize = 2_500;

export async function reapExpiredGuestTransfers(deadlineAtMs: number): Promise<number> {
  const count = await unsafeTransactionWithDeadline(Math.min(deadlineAtMs, Date.now() + 5_000), async (executor) => {
    const deleted = await executor.query(
      `DELETE FROM auth.guest_transfer_jobs WHERE job_id IN (
         SELECT job_id FROM auth.guest_transfer_jobs WHERE expires_at <= now()
         ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
       ) RETURNING job_id`, [expiryBatchSize],
    );
    return deleted.rows.length;
  });
  if (count === expiryBatchSize) {
    console.warn({ domain: "backend", action: "guest_transfer_expiry_batch_full", deleted: count });
  }
  return count;
}
