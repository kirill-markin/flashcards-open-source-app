// Module boundary: the card INSERT that infra/selfhost/mcp-card-images-acceptance.mjs sends through MCP
// sql_execute, parsed by the real agent SQL dialect, so the live acceptance cannot fail on fixture
// syntax (explicit columns, tags as a parenthesized list, RETURNING card_id). No database, no network.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { parseSqlStatement } from "../sqlDialect";

type AcceptanceModule = Readonly<{ syntheticCardInsertSql: (front: string) => string }>;

const acceptanceModulePath = join(__dirname, "../../../../../infra/selfhost/mcp-card-images-acceptance.mjs");

test("the acceptance's synthetic card INSERT parses in the agent SQL dialect with one tag and RETURNING card_id", async () => {
  const acceptance = (await import(acceptanceModulePath)) as AcceptanceModule;
  const front = "SYNTHETIC card images 0123456789abcdef: what does this fixture card test?";
  const statement = parseSqlStatement(acceptance.syntheticCardInsertSql(front));
  assert.equal(statement.type, "insert");
  if (statement.type !== "insert") return;
  assert.equal(statement.resourceName, "cards");
  assert.deepEqual(statement.columnNames, ["front_text", "back_text", "tags"]);
  assert.equal(statement.rows.length, 1);
  const tagsCell = statement.rows[0]?.[2];
  assert.deepEqual(tagsCell, ["nibomo-synthetic"]);
  assert.notEqual(statement.returning, null);
  assert.match(JSON.stringify(statement.returning), /card_id/u);
});
