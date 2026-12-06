import { readFileSync } from "node:fs";
import { z } from "zod";
import { finalizeInterruptedRunWithExecutor } from "../chat/runs/finalization";
import { selectChatRunForUpdateWithExecutor, selectSessionForUpdateWithExecutor } from "../chat/runs/repository";
import { CHAT_RUN_INTERRUPTED_ERROR } from "../chat/terminalErrors";
import { transactionWithWorkspaceScope } from "../database";
import { closeDatabasePool } from "../database/core";
import { isStandaloneDeployment } from "../deployment/standalone";

const candidateSchema = z.object({
  runId: z.guid(),
  userId: z.string().min(1),
  workspaceId: z.guid(),
});

async function main(): Promise<void> {
  if (!isStandaloneDeployment()) {
    throw new Error("Chat restore maintenance requires NIBOMO_DEPLOYMENT=standalone.");
  }

  const candidates = readFileSync(0, "utf8").trimEnd().split("\n")
    .map((line) => candidateSchema.parse(JSON.parse(line)));
  try {
    for (const { runId, ...scope } of candidates) {
      await transactionWithWorkspaceScope(scope, async (executor) => {
        const run = await selectChatRunForUpdateWithExecutor(executor, scope, runId);
        if (run === null) {
          throw new Error(`Restored chat run ${runId} is missing from its workspace scope.`);
        }
        if (run.status !== "queued" && run.status !== "running") {
          return;
        }

        await selectSessionForUpdateWithExecutor(executor, scope, run.session_id);
        await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
      });
    }
  } finally {
    await closeDatabasePool();
  }
}

main().catch((error: unknown) => {
  console.error("Restored chat run finalization failed.", error);
  process.exitCode = 1;
});
