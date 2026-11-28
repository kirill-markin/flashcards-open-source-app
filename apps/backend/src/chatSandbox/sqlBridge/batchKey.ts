import { z } from "zod";

export const chatSqlBatchKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);

export const chatKeyedSqlRecovery = "Load the checkpoint saved under /work by a completed command. Use the same batchKey and byte-for-byte SQL to retry exactly or to check with tools.sql.batchStatus({ sql, batchKey }) without executing it. A no_receipt result permits splitting only in a new run of the same chat, before starting any command that could write that key. Before sending replacements, use a completed command to save the replacement batches under new keys in /work and retire the original key in the same saved plan. From then on, resume using only the replacement keys.";
