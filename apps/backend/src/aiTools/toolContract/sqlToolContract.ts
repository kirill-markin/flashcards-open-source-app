import { z } from "zod";
import { REVIEW_FLOW_INSTRUCTIONS } from "../../agent/reviewContract";
import { supportedChatFileExtensions, supportedChatImageMediaTypes } from "../../chat/attachmentPolicy";
import { maximumImageIngestionOriginalBytes } from "../../mediaAssets/validators";
import { getConfiguredPublicAppOrigin } from "../../shared/publicUrls";
import type { AgentSqlPayload, AgentSqlPayloadWithWorkspace, AgentSqlSinglePayload } from "../agentSql/shared";
import { REVIEW_EVENT_RATING_DESCRIPTION } from "../sqlDialect/schema";
import { NIBOMO_APP_CLAUSE } from "./assistantContract";
import { MAX_SQL_BATCH_STATEMENT_COUNT, MAX_SQL_RECORD_LIMIT } from "./sqlToolLimits";

export const SQL_QUERY_TOOL_NAME = "sql_query";
export const SQL_EXECUTE_TOOL_NAME = "sql_execute";

const workspaceIdStringSchema = z.string().trim().check(z.guid()).toLowerCase();

export const optionalWorkspaceIdArgument = workspaceIdStringSchema
  .optional()
  .describe(
    "Workspace UUID from list_workspaces; omit for the selected default.",
  );

export const SQL_QUERY_TOOL_INPUT_SCHEMA = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .describe(
      "One or more semicolon-separated read statements.",
    ),
  workspaceId: optionalWorkspaceIdArgument,
});

export const SQL_EXECUTE_TOOL_INPUT_SCHEMA = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .describe(
      "One or more semicolon-separated write statements.",
    ),
  workspaceId: optionalWorkspaceIdArgument,
});

export const FRONT_BACK_CONTRACT = [
  "Card side contract. front_text is a recall prompt that never reveals the correct answer. Use a term for vocabulary and definitions or a question for concepts, facts and procedures. back_text holds the answer and may be long. One fact per card.",
  "- For a source question with answer choices, keep the question and all original choices on the front, preserving their wording, labels and order without marking the correct choice. Start the back with the text of each correct choice and its original label, if present. Change the question format only if the user asks.",
  "- Keep other fronts short. Write a longer front only when the user asks or similar cards in the same deck or tag already use long fronts.",
  "- When the user wants to study the same material in both directions, offer two separate cards, one per direction. If asked to create them, keep existing cards and add only missing directions.",
  "- Briefly explain that the directions test different recall skills, such as recognizing a word and recalling it from its meaning. Each card has its own review schedule, so the two directions can come due at different intervals.",
].join("\n");

/**
 * Canonical Markdown and LaTeX authoring contract for every agent surface.
 * Card content stays untouched; agents author decoded values and verify writes.
 */
export const CARD_AUTHORING_CONTRACT =
  "Card fields hold decoded Markdown, real LFs, supported LaTeX. One LF stays within its Markdown paragraph; two make a blank line/new paragraph; a literal `\\n` or `\\\"` outside code and math is rejected. Two or more images alone in one paragraph show side by side as a gallery; a blank line or hard line break between images stacks them. Lines in and around `$$` blocks and code fences also end with real LFs; break a formula line with stored `\\\\`, never `\\n`; a `\\n` that is part of code, as in `printf(\"a\\n\")`, is stored as written. At JSON boundary, `\\n` becomes LF and `\\\\frac` becomes stored `\\frac`. Use `$...$` inline for a short expression inside a sentence, with no space just inside either `$` and no digit right after the closing `$`; write a standalone display formula as its own block, with `$$` alone on the opening and closing lines and a blank line before and after it or the start or end of the field, because a `$$` block that does not stand alone stays literal. Escape a currency `$` as `\\$` (`\\\\$` at the JSON boundary). Put math only in a plain paragraph that holds no link, image, bold, italic, strikethrough, or code anywhere in it, and keep it out of headings, lists, tables, blockquotes, code blocks, and raw HTML, and off any side using reference-style link or image definitions; anywhere else it stays literal. After multiline/LaTeX writes, compare read-back with intended decoded text; repair only accidental transport double-escaping, preserving literal escapes intentionally requested/taught by user/card.";

export const CARD_AUTHORING_TOOL_CALL_EXAMPLE =
  "{\"sql\":\"INSERT INTO cards (front_text, back_text, tags) VALUES ('Question?', 'Answer: the ratio $a/b$ is written as\\n\\n$$\\n\\\\frac{a}{b}\\n$$', ('math'))\"}";

/**
 * Product rules for the back side of a card. Shared so the in-app chat system
 * prompt and the MCP `card_authoring` guide state them once. Each entry is a
 * ready-to-use bullet line; the consuming surface supplies its own heading.
 */
export const CARD_BACK_SIDE_RULE_LINES = Object.freeze([
  "- Back side must start with the direct answer.",
  "- Format a back side longer than one short sentence as real Markdown: blank lines between paragraphs, short lists where they help scanning.",
  "- Use an example only when it helps recall and follows the rules for supplied material.",
  "- For code cards, put concrete code in fenced Markdown code blocks on the back side.",
]);

export const CARD_SUPPLIED_MATERIAL_RULE_LINES = Object.freeze([
  "- For cards based on supplied material, preserve its claims and qualifiers by default. Keep exact wording when the user requests it.",
  "- Flag possible source errors separately to the user. Include corrections or outside material, such as extra facts or examples, only when the user explicitly asks for them in the cards.",
  "- Check both sides of every card against the relevant source before saving, including in every batch.",
  "- If a source detail is missing or unclear, ask for clarification when the request depends on it. Otherwise leave it out, continue with independently supported cards, and tell the user what you omitted and why.",
]);

/**
 * Tagging rules for newly authored cards, shared by the chat system prompt and
 * the MCP `card_authoring` guide.
 */
export const CARD_TAGGING_RULE_LINES = Object.freeze([
  "- Every newly proposed card must include at least one tag.",
  "- Reuse existing workspace tags whenever that is logically appropriate.",
]);

/**
 * Duplicate check that precedes any card or deck creation, shared by the chat
 * system prompt and the MCP `card_authoring` guide.
 */
export const CARD_DUPLICATE_CHECK_RULE_LINES = Object.freeze([
  "- Before creating any card or deck, silently check the workspace for exact or similar items with a SELECT.",
  "- Mention only real overlaps; when there are none, do not raise duplicates with the user.",
]);

/**
 * Style-alignment rules that keep generated cards close to the cards the user
 * already writes, shared by the chat system prompt and the MCP
 * `card_authoring` guide.
 */
export const CARD_STYLE_ALIGNMENT_RULE_LINES = Object.freeze([
  "- Unless the user asked for a format, first SELECT a few related existing cards and follow the user's local style where it keeps the card side contract.",
  "- Preserve patterns such as examples on backs, punctuation, sentence length, Markdown density and tag style; when similar cards conflict, follow the closest topic or deck.",
]);

/**
 * Preservation rules for the managed image references the server itself writes
 * into card text, shared by the chat system prompt and the MCP
 * `card_authoring` guide.
 *
 * They exist because the attachment is asynchronous: the generated-image tool
 * answers as soon as the job is durable, while
 * `appendPendingManagedImageToCardSideInExecutor` has written only a
 * `fcasset:<id>?state=pending` marker that the promotion job
 * (`apps/backend/src/chat/cardImages/promotion/`) rewrites to `fcasset:<id>`
 * afterwards. A model that composes its next UPDATE from a read taken before
 * the attachment therefore overwrites the reference without ever having seen
 * it, and the asset keeps no record of the card it was on.
 *
 * A shape change on the stored text costs three things. It stops the reference
 * rendering as an image. Before settlement it also costs the image itself,
 * because `markPendingManagedImageReadyOnCardSideInExecutor` in
 * `apps/backend/src/cards/managedMedia/` settles only an exact Markdown image
 * destination and fails the promotion job permanently when it no longer finds
 * one. And it moves the reference out of the snapshot merge's restore set:
 * `collectStoredImageReferencesBySide` in `managedImageSnapshotMerge.ts`
 * gathers restore candidates through
 * `extractManagedMediaImageReferenceSources`, which returns active Markdown
 * images only, so a link or a code-fenced reference is never a candidate. The
 * next stale client snapshot push - the ordinary case that merge exists for,
 * and a review alone triggers one - then stores text without the reference,
 * nothing puts it back, and the card's record of the asset is gone for good.
 *
 * The leniency of `textsMentionMediaAssetId` in the same file belongs to the
 * incoming snapshot, not to this: it counts a link, or any other mention of the
 * id, in the text a client is pushing as still referenced, which is what leaves
 * a person editing their own card alone.
 *
 * The last line repeats, in its general form, the rule the chat's
 * generated-image policy states for its own surface: the reference lives in
 * card text and never in a reply.
 */
export const CARD_MANAGED_IMAGE_RULE_LINES = Object.freeze([
  "- The server writes generated images straight into front_text and back_text as Markdown image nodes whose destination starts with fcasset:, and it can do so seconds after the image tool has already answered, so a card you read a moment ago may already carry one you have not seen.",
  "- Before rewriting front_text or back_text on a card that may carry one, SELECT the current text and explicitly name card_version. Guard the UPDATE with card_id and card_version, and reproduce each fcasset: destination exactly.",
  "- Reproduce each reference in the shape you found it: one written as a Markdown image in ordinary body text stays exactly that, and one the person already turned into a link or moved into a code fence stays that way too, because they wrote it that way on purpose.",
  "- Changing that shape is never a safe edit: a settled reference stops rendering as an image on the card, and a reference the server has not finished attaching yet is lost for good, because the server comes back looking for the Markdown image it wrote and gives up when it is gone.",
  "- Dropping an fcasset: reference deletes that image from the card, and nothing records which card it belonged to, so it cannot be put back.",
  "- These references belong in card text only: never repeat fcasset: markdown, or the storage details behind it, in a reply to the user.",
]);

const SQL_QUERY_PAGED_READ_EXAMPLE_LINE =
  "- sql_query => {\"sql\": \"SELECT * FROM cards ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}";
const SQL_QUERY_TAG_FILTER_EXAMPLE_LINE =
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards WHERE tags OVERLAP ('english', 'slang') ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}";

export const SQL_QUERY_TOOL_PROMPT_EXAMPLE_LINES = Object.freeze([
  "- sql_query => {\"sql\": \"SHOW TABLES\"}",
  "- sql_query => {\"sql\": \"DESCRIBE workspace\"}",
  "- sql_query => {\"sql\": \"SHOW COLUMNS FROM cards\"}",
  SQL_QUERY_PAGED_READ_EXAMPLE_LINE,
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards ORDER BY RANDOM() LIMIT 3 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards WHERE LOWER(front_text) LIKE '%example%' OR LOWER(back_text) LIKE '%example%' ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards UNNEST tags AS tag WHERE LOWER(tag) = 'typescript' ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT tag, COUNT(*) AS cards_count FROM cards UNNEST tags AS tag WHERE LOWER(tag) IN ('english', 'slang') GROUP BY tag ORDER BY cards_count DESC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards UNNEST tags AS tag WHERE LOWER(tag) NOT IN ('humor', 'internet') ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT * FROM workspace LIMIT 1 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT * FROM review_events WHERE card_id = '00000000-0000-4000-8000-000000000000' ORDER BY reviewed_at_server DESC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT tag, COUNT(*) AS cards_count FROM cards UNNEST tags AS tag GROUP BY tag ORDER BY cards_count DESC LIMIT 100 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT * FROM cards WHERE status = 'active' AND (due_at IS NULL OR due_at <= NOW()) ORDER BY due_at ASC, created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards UNNEST tags AS tag WHERE LOWER(tag) = 'english' AND (LOWER(front_text) LIKE '%example%' OR LOWER(back_text) NOT LIKE '%draft%') ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  "- sql_query => {\"sql\": \"SELECT card_id, front_text, back_text, tags FROM cards WHERE tags = () ORDER BY created_at DESC, card_id ASC LIMIT 20 OFFSET 0\"}",
  SQL_QUERY_TAG_FILTER_EXAMPLE_LINE,
]);

const SQL_EXECUTE_CREATE_CARD_EXAMPLE_LINE =
  "- sql_execute => {\"sql\": \"INSERT INTO cards (front_text, back_text, tags) VALUES ('Q?', 'A', ('grammar')) RETURNING card_id, front_text, back_text\"}";
const SQL_EXECUTE_TAG_FILTER_EXAMPLE_LINE =
  "- sql_execute => {\"sql\": \"DELETE FROM cards WHERE tags OVERLAP ('some-tag')\"}";

/**
 * Write-only example lines for the split `sql_execute` surface. They cover only
 * the mutation statements (`INSERT`, `UPDATE`, `DELETE`).
 *
 * No INSERT here passes an empty tag list: every newly authored card must carry
 * at least one tag (`CARD_TAGGING_RULE_LINES`), so the `()` literal is shown
 * only on an UPDATE that deliberately clears the tags of an existing card.
 */
export const SQL_EXECUTE_TOOL_PROMPT_EXAMPLE_LINES = Object.freeze([
  `- sql_execute => ${CARD_AUTHORING_TOOL_CALL_EXAMPLE}`,
  "- sql_execute => {\"sql\": \"INSERT INTO cards (front_text, back_text, tags) VALUES ('Q?', 'A', ('grammar', 'a1'))\"}",
  "- sql_execute => {\"sql\": \"UPDATE cards SET back_text = 'Updated answer' WHERE card_id = '00000000-0000-4000-8000-000000000000'\"}",
  "- sql_execute => {\"sql\": \"UPDATE cards SET tags = () WHERE card_id = '00000000-0000-4000-8000-000000000000'\"}",
  "- sql_execute => {\"sql\": \"UPDATE cards SET back_text = 'First update' WHERE card_id = '00000000-0000-4000-8000-000000000000'; UPDATE cards SET back_text = 'Second update' WHERE card_id = '00000000-0000-4000-8000-000000000001'\"}",
  "- sql_execute => {\"sql\": \"DELETE FROM decks WHERE deck_id IN ('00000000-0000-4000-8000-000000000000')\"}",
  SQL_EXECUTE_TAG_FILTER_EXAMPLE_LINE,
  SQL_EXECUTE_CREATE_CARD_EXAMPLE_LINE,
  "- sql_execute => {\"sql\": \"DELETE FROM cards WHERE card_id = '00000000-0000-4000-8000-000000000000' RETURNING *\"}",
]);

const NIBOMO_MCP_SETUP_URL = "https://nibomo.com/docs/mcp-connector/";
const NIBOMO_API_REFERENCE_URL = "https://nibomo.com/docs/api/";

/**
 * Shared dialect description fragment. `SQL_DIALECT_GUIDE` is its only
 * consumer: no SQL tool description composes it, because every tool description
 * is metadata under a character budget and restates only the few facts a call
 * cannot get right by guessing.
 *
 */
const SQL_DIALECT_DESCRIPTION_LINES = Object.freeze([
  "This is not full PostgreSQL.",
  CARD_AUTHORING_CONTRACT,
  "Cards, decks, review_events, and workspace are already scoped to the selected workspace.",
  "Use one JSON object: {\"sql\": \"...\"}.",
  `Public docs: ${NIBOMO_MCP_SETUP_URL} and ${NIBOMO_API_REFERENCE_URL}.`,
  "Published resources: workspace, cards, decks, review_events.",
  "Resource semantics: cards have no deck_id column and no deck membership.",
  "A deck is a saved tag filter whose tags column defines the filter, so the only association between a card and a deck is matching tags.",
  "Decks expose deck_id, name, tags, created_at, and updated_at, and have no description column.",
  REVIEW_EVENT_RATING_DESCRIPTION,
  "Multiple supported statements may be separated with semicolons in one sql string.",
  `A batch may contain at most ${MAX_SQL_BATCH_STATEMENT_COUNT} statements.`,
  "Schema discovery (SHOW TABLES, DESCRIBE, SHOW COLUMNS) must be its own read call and must never share a semicolon-separated sql string with statements that depend on its result, because the whole batch is composed before any statement runs.",
]);

/**
 * Shared WHERE-clause grammar fragment. UPDATE and DELETE resolve their target
 * rows through the same SELECT evaluator, so the read and write surfaces must
 * advertise exactly the same WHERE forms. The fragment is a bare
 * semicolon-separated list of forms with no "WHERE" framing and no trailing
 * conjunction of its own, so each surface can end its own sentence with it.
 * Semicolons mark the item boundaries because several items carry multi-clause
 * explanations of their own.
 */
const SQL_WHERE_SUPPORTED_FORMS_DESCRIPTION =
  "parenthesized AND/OR groups where AND binds tighter than OR; scalar comparison with =, <, <=, >, and >=; IS NULL and IS NOT NULL; LIKE, NOT LIKE, ILIKE, LOWER(column) LIKE '...', LOWER(column) NOT LIKE '...', LOWER(column) ILIKE '...', and LOWER(column) = 'value', which is a case-insensitive whole-string LIKE match, so % and _ in the value are wildcards rather than literal characters; exact value matches via column IN (...); case-insensitive exact string matches via LOWER(column) IN (...) and LOWER(column) NOT IN (...); array comparison against a literal tag list such as tags = ('english', 'slang'), which is exact set equality, meaning the row array must equal exactly the listed values, order-independent and case-sensitive, so a card carrying any additional tag does not match; tags = () for rows with no tags; array-column intersection such as tags OVERLAP ('english', 'slang') for rows carrying at least one of the listed values, compared exactly and case-sensitively, so pass tag values as they are stored; for cards carrying all of several tags, combine intersections such as tags OVERLAP ('english') AND tags OVERLAP ('slang'); MATCH('text') to keep rows where any column of the row contains that text as a case-insensitive substring (it scans every column, including tags and JSON metadata, and there is no tokenization, so prefer one word or an exact phrase)";

/**
 * Text-only WHERE forms. The pattern family (LIKE, NOT LIKE, ILIKE and
 * `LOWER(column) = 'value'`, which the parser compiles into the same `like`
 * predicate, so `%` and `_` stay wildcards there too) is gated by
 * `LIKE_SUPPORTED_COLUMN_TYPES` in
 * `apps/backend/src/aiTools/sqlDialect/selectExecutor.ts` and rejects non-text
 * columns. `column IN (...)` and `LOWER(column) IN (...)` are separate `in`
 * predicates that the same gate does not cover, so the dialect accepts them on a
 * filterable array column such as `tags`; `rowMatchesInPredicate` then returns
 * `false` for the array column value before negation is applied, so the plain,
 * the lowered, and the negated lowered form all match no rows. Only the lowered
 * forms are text-only: `parseLoweredStringLiteralList` accepts string literals
 * alone, while the plain form parses its literals with `parseSqlLiteral` and
 * `valuesEqual` compares them strictly, so `column IN (1, 2)` and
 * `column IN (true)` do compare and do match. The negation exists only as
 * `LOWER(column) NOT IN (...)`: `predicateParser.ts` has no plain
 * `column NOT IN (...)` branch, so that spelling reaches the
 * unsupported-predicate error for every column type. `metadata` reaches neither
 * gate because the dialect schema marks it `filterable: false`.
 *
 * The closing `filterable`/`sortable` rule is stated generally, not per column:
 * naming one rejected column leaves an agent that tries any other with a bare
 * rejection and nothing it could have read first. `DESCRIBE` already returns
 * both flags per column, so the rule is actionable as stated. Every surface takes it from here: do not restate it as a local
 * literal anywhere that already composes this constant.
 *
 * The `sortable` half carries its GROUP BY exception because
 * `validateAggregateSelect` in `selectExecutor.ts` never reads `sortable`: it
 * accepts any ORDER BY item naming an aggregate output or a GROUP BY column,
 * so `SELECT replica_id, COUNT(*) FROM review_events GROUP BY replica_id
 * ORDER BY replica_id` succeeds. `validateRowOrderBy`, the only reader of
 * the flag, runs on the wildcard and projected paths alone.
 *
 * The NULL ordering sentence is `compareRowValues` in `selectExecutor.ts`,
 * which `applyOrderBy` uses on every ORDER BY path; `parseOrderBy` accepts no
 * NULLS FIRST/LAST, so the `IS NOT NULL` filter is the only way to change it.
 * Which cards hold NULL in each fsrs_* column is the `cards_fsrs_state_invariants`
 * constraint in `db/migrations/0078_fsrs_card_state_invariants.sql`.
 *
 * Every outcome claim here is read out of the evaluator. Do not add an intuited
 * one: it would ship a wrong mental model into `SQL_DIALECT_GUIDE`. No tool
 * description composes it, so it is not under a character budget.
 */
const SQL_TEXT_COLUMN_FORMS_DESCRIPTION =
  "LIKE, NOT LIKE, ILIKE, their LOWER(column) variants, and LOWER(column) = 'value' apply only to text-valued columns, meaning the string, uuid, and datetime column types; on array columns such as tags they are rejected with a clear error. LOWER(column) IN (...) and LOWER(column) NOT IN (...) compare text values only; plain column IN (...) compares the column value exactly, so pass integer and boolean literals unquoted. On an array column such as tags none of these IN forms are rejected, but they all match no rows. The negated form exists only as LOWER(column) NOT IN (...); a plain column NOT IN (...) is rejected as an unsupported predicate for every column type. Match tags with tags OVERLAP ('english') or tags = ('english', 'slang') instead. DESCRIBE and SHOW COLUMNS report filterable and sortable per column: a column with filterable false is rejected in a WHERE clause, and a column with sortable false is rejected in ORDER BY unless it is a GROUP BY column. In ORDER BY, NULL sorts before every value ascending and after every value descending; never-reviewed cards have NULL in fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at, and fsrs_scheduled_days, so add WHERE column IS NOT NULL to keep them out of an ascending sort on one of those columns, while fsrs_step_index is NULL on every card outside the learning and relearning states. Read both flags before filtering or sorting on an unfamiliar column; metadata, for one, is neither.";

/**
 * Shared supported-forms sentence. `SQL_DIALECT_GUIDE` is its only consumer, so
 * every surface advertises the same SELECT grammar: no tool description carries
 * it, because each is under a character budget and points at the `sql_dialect`
 * guide instead, which `get_guide` serves to MCP and to the in-app chat alike.
 */
export const SQL_SELECT_SUPPORTED_FORMS_DESCRIPTION =
  `SELECT supports projected column lists, COUNT(*), SUM, AVG, MIN, MAX, GROUP BY, NOW(), standalone ORDER BY RANDOM(), and cards UNNEST tags AS tag. SELECT WHERE clauses support ${SQL_WHERE_SUPPORTED_FORMS_DESCRIPTION}. ${SQL_TEXT_COLUMN_FORMS_DESCRIPTION}`;

/**
 * Tag filtering on the write side. `UNNEST` only exists in `SELECT`, so `OVERLAP`
 * is the only way to target rows by tag in `UPDATE` and `DELETE`.
 */
export const SQL_MUTATION_TAG_FILTER_DESCRIPTION =
  "Filter by tag in UPDATE and DELETE with tags OVERLAP ('tag'), because UNNEST is only available in SELECT.";

/**
 * Write-side result projection for `SQL_DIALECT_GUIDE`. Descriptions under a
 * character budget, such as the always-loaded MCP `sql_execute` description,
 * state the same rule in one shorter sentence of their own instead of composing
 * this constant.
 */
export const SQL_RETURNING_DESCRIPTION =
  "INSERT, UPDATE, and DELETE accept a trailing RETURNING * or RETURNING col1, col2 clause; without it INSERT and UPDATE return only the identifier column and DELETE returns no rows. DELETE RETURNING reports each row as it was before deletion. Prefer a narrow column list over RETURNING *.";

/**
 * Write-side mirror of the WHERE grammar, composed from the same predicate
 * guidance as `SQL_SELECT_SUPPORTED_FORMS_DESCRIPTION`. `SQL_DIALECT_GUIDE` is
 * its only consumer.
 * Runtime parsing lives in `apps/backend/src/aiTools/sqlDialect/predicateParser.ts`.
 */
const SQL_MUTATION_WHERE_SUPPORTED_FORMS_DESCRIPTION =
  `UPDATE and DELETE WHERE clauses support ${SQL_WHERE_SUPPORTED_FORMS_DESCRIPTION}. ${SQL_TEXT_COLUMN_FORMS_DESCRIPTION} ${SQL_MUTATION_TAG_FILTER_DESCRIPTION}`;

/**
 * Batch atomicity, shared by `SQL_DIALECT_GUIDE` and `BULK_AUTHORING_GUIDE`.
 * The always-loaded `sql_execute` description, under a character budget, makes
 * the same all-or-nothing promise in its own condensed words, so a change here
 * does not reach it.
 */
export const SQL_BATCH_ATOMICITY_DESCRIPTION =
  "Mutation batches are applied atomically: all statements succeed or the whole batch fails.";

/**
 * Self-contained bulk-write split arithmetic for `SQL_DIALECT_GUIDE` and
 * `BULK_AUTHORING_GUIDE`, so an agent can size a batch without
 * cross-referencing other lines. The always-loaded MCP `sql_execute`
 * description restates the same caps in one shorter sentence instead of
 * composing this constant.
 *
 * Deliberately limited to the three limits the dialect actually enforces on
 * every write surface. Result-payload budgets differ per surface (`sql_query`
 * truncates a single `SELECT` to the rows that fit whenever dropping rows
 * leaves at least one row that fits, and rejects every other oversized read;
 * `sql_execute` shrinks the already committed write instead, shortening the
 * echoed statement text first and only when that makes the emitted payload
 * smaller, then dropping the returned rows if the payload is still over budget;
 * and the in-app chat caps its own serialized SQL tool results in
 * `createSqlToolSuccessResult`, `apps/backend/src/chat/openai/tools/toolResults.ts`), so
 * they are not stated here.
 */
export const SQL_BULK_WRITE_SPLIT_DESCRIPTION =
  `Bulk-write split arithmetic: at most ${MAX_SQL_RECORD_LIMIT} rows affected per statement, at most ${MAX_SQL_BATCH_STATEMENT_COUNT} statements per batch, and a batch must not mix read and write statements. Split larger work across separate statements or separate tool calls.`;

export const SQL_QUERY_TOOL_DESCRIPTION = [
  "Read-only Nibomo SQL, not full PostgreSQL: SHOW TABLES, DESCRIBE, SHOW COLUMNS FROM and SELECT over workspace, cards, decks and review_events.",
  "A deck is a saved tag filter; cards have no deck_id.",
  `At most ${MAX_SQL_RECORD_LIMIT} rows per SELECT; paginate with ORDER BY, LIMIT, OFFSET; after data.rowsTruncated continue at OFFSET data.offset + data.rowCount.`,
  "Run schema discovery in its own call.",
  "Grammar and examples: get_guide(sql_dialect).",
].join(" ");

export const SQL_EXECUTE_TOOL_DESCRIPTION = [
  "Creates, updates or deletes cards and decks with Nibomo SQL INSERT, UPDATE or DELETE, not full PostgreSQL; cannot write review_events or FSRS state.",
  "front_text prompts recall without revealing the correct answer. New cards need at least one tag.",
  `One call is an atomic batch of up to ${MAX_SQL_BATCH_STATEMENT_COUNT} semicolon-separated writes, ${MAX_SQL_RECORD_LIMIT} affected rows each.`,
  "Arrays: ('a', 'b'), or () to clear; filter UPDATE and DELETE by tag with tags OVERLAP ('tag'); RETURNING col1, col2 returns affected rows.",
  "Before saving source-based cards, get missing rules from get_guide(card_authoring). After saving, give the count and link to the card as the guide shows or use data.reviewUrl for many. Offer to study.",
  "ok true with data.rowsOmitted or top-level truncated true: the write landed; never resend it, SELECT to check.",
].join(" ");

/**
 * On-demand guide bodies, served by the `get_guide` tool on MCP and the chat
 * and by the REST guide route.
 *
 * A guide composes the shared constants it covers (and
 * `REVIEW_FLOW_INSTRUCTIONS`) rather than restating them, so a rule that
 * changes in its own constant changes in the guide too. Guides are the intended
 * home for the long tail of instructions a client only needs at a specific
 * moment.
 *
 * Before trimming or editing a guide body, grep for every constant it composes:
 * a guide body is not proof the text lives only there, and several constants
 * are shared with other surfaces. Every REST review route also returns
 * `REVIEW_FLOW_INSTRUCTIONS` in full with each result, so editing that block
 * silently rewrites those results. The in-app chat system prompt composes some
 * of the same constants too, and an MCP client never sees it.
 */
export const SQL_DIALECT_GUIDE = [
  "SQL dialect guide.",
  ...SQL_DIALECT_DESCRIPTION_LINES,
  "Supported statements: SHOW TABLES, DESCRIBE <resource>, SHOW COLUMNS FROM <resource>, and SELECT on sql_query; INSERT, UPDATE, and DELETE on sql_execute.",
  `SELECT returns at most ${MAX_SQL_RECORD_LIMIT} rows per statement, and INSERT, UPDATE, and DELETE affect at most ${MAX_SQL_RECORD_LIMIT} rows per statement.`,
  "Paginate inside the SQL string with LIMIT and OFFSET; there is no cursor and no separate pagination argument. data.hasMore is true when rows remain after this page.",
  "A single SELECT whose result is too large comes back partial rather than failing whenever dropping rows leaves at least one row that fits; every other oversized read fails, so handle that error too. On a partial result data.rows holds the leading rows that fit, data.rowsTruncated is true, and data.totalRowCount reports how many rows the statement produced, i.e. after WHERE, UNNEST, and any GROUP BY. When those rows are not enough, narrow the query, or read the dropped rows by repeating it at OFFSET = data.offset + data.rowCount; the usual data.offset + data.limit step skips them, because data.limit stays the limit you asked for.",
  SQL_SELECT_SUPPORTED_FORMS_DESCRIPTION,
  SQL_MUTATION_WHERE_SUPPORTED_FORMS_DESCRIPTION,
  "Array columns (e.g. tags) take a parenthesized list: ('tag1', 'tag2'), or () for empty.",
  SQL_RETURNING_DESCRIPTION,
  "A write whose result is too large still succeeds and is never rejected for size: data.sqlOmitted true means the echoed data.sql and data.normalizedSql were shortened, and data.rowsOmitted true means the returned rows were dropped. Do not repeat that write; SELECT the rows an INSERT or UPDATE left when you need them, while rows a DELETE removed are gone, so use smaller batches to keep them.",
  SQL_BATCH_ATOMICITY_DESCRIPTION,
  SQL_BULK_WRITE_SPLIT_DESCRIPTION,
  "Examples (tool-call JSON):",
  ...SQL_QUERY_TOOL_PROMPT_EXAMPLE_LINES,
  ...SQL_EXECUTE_TOOL_PROMPT_EXAMPLE_LINES,
].join("\n");

function resolveCardWebAppOrigin(): string | undefined {
  try {
    return getConfiguredPublicAppOrigin();
  } catch {
    return undefined;
  }
}

const CARD_WEB_APP_ORIGIN: string | undefined = resolveCardWebAppOrigin();

/**
 * Where a card lives on the web, so an agent can hand the user a link instead of
 * an id alone. Filed under its own heading in `CARD_AUTHORING_GUIDE` below (see
 * `CARD_WEB_URL_GUIDE_LINES`) and spread into the in-app chat's card rules
 * (`buildCardRulesSection` in `apps/backend/src/chat/shared.ts`), which state
 * the `card_authoring` guide inline. It stays one sentence,
 * because the chat pays for it on every model call of every turn while the
 * guide body is fetched once on demand.
 *
 * It is not appended to a SQL result: `get_guide` serves a guide body with no
 * result-size budget, while every SQL result is measured
 * (`apps/backend/src/aiTools/agentSql/resultBudget.ts`), so the same sentence
 * appended to a write result would push a mutation sitting just under the
 * budget into truncation and cost it the payload it kept before.
 *
 * Empty when the deployment configured no usable app origin, whether it is
 * unset or set to a value `parsePublicOrigin` rejects: a self-hosted backend
 * without one has no link to give, and a template with a missing or malformed
 * host is worse than no line at all. Catching the rejection matters beyond the
 * text, because this resolves at module load on Lambdas that never call
 * `validatePublicUrlConfiguration()` (`apps/backend/src/entrypoints/lambda-mcp.ts`),
 * where a thrown parse error would fail the import and take the whole MCP
 * surface down over one cosmetic sentence. The explicit local policy
 * (`AUTH_MODE=none` with `ALLOW_INSECURE_LOCAL_AUTH=true` and no
 * `PUBLIC_APP_BASE_URL`) is the unset case on purpose: a `localhost` link would
 * be wrong for an agent talking to a deployed stack, and it is only a
 * development convenience.
 *
 * The places that advertise this subject do not follow that condition and
 * must not. `SQL_EXECUTE_TOOL_DESCRIPTION` above and `GET_GUIDE_TOOL_DESCRIPTION`
 * (`apps/backend/src/aiTools/toolRegistry/specs.ts`) name the web link in
 * `tools/list`, which is a published contract that must not vary by environment
 * and is measured in `apps/backend/src/mcp/toolBudgets.test.ts`;
 * `GUIDE_TOPIC_DESCRIPTIONS` below names it in the REST discovery topic list
 * (`apps/backend/src/agent/discovery.ts`), and `STUDY_GUIDE` points to it. A
 * deployment with no usable app origin therefore advertises a `card_authoring` topic whose body carries no
 * link line, which costs the agent a guide read that answers less than the
 * advertisement promised and nothing more.
 *
 * It names no surface-specific field, because `get_guide` answers the MCP and
 * chat tools and the REST agent routes alike, and only the tools put the
 * resolved workspace on the payload
 * (`buildAgentSqlToolPayload`). The route accepts any
 * workspace id this backend mints rather than a strict RFC 4122 UUID.
 *
 * The origin resolves once at module load, because `GUIDE_BODIES` below hands
 * its callers a plain string and serving a computed body would change that
 * map's value type and every lookup through it, so a test that sets
 * `PUBLIC_APP_BASE_URL` after importing this module does not move this line.
 */
export const CARD_WEB_URL_LINES: ReadonlyArray<string> = CARD_WEB_APP_ORIGIN === undefined
  ? []
  : [
    `A card's web link is ${CARD_WEB_APP_ORIGIN}/w/<workspaceId>/library/cards/<card_id>; card_id comes back from a SELECT on cards and from an INSERT or UPDATE without RETURNING (data.rows, or data.statements[].rows in a batch). Give it when the user asks where a card is.`,
  ];

/**
 * The workspace's web Review page, under the same origin and the same no-origin rule as
 * `CARD_WEB_URL_LINES`. One link per write rather than one per card: the per-card pattern above
 * already lets the model build a single card's link.
 */
export function buildWorkspaceReviewUrl(workspaceId: string): string | null {
  return CARD_WEB_APP_ORIGIN === undefined ? null : `${CARD_WEB_APP_ORIGIN}/w/${workspaceId}/review`;
}

function hasInsertedCards(data: AgentSqlPayload): boolean {
  const statements: ReadonlyArray<AgentSqlSinglePayload> = data.statementType === "batch"
    ? data.statements
    : [data];
  return statements.some((statement) =>
    statement.statementType === "insert" && statement.resource === "cards" && statement.affectedCount > 0);
}

export function buildAgentSqlToolPayload(
  data: AgentSqlPayload,
  workspaceId: string,
): AgentSqlPayloadWithWorkspace {
  const reviewUrl = hasInsertedCards(data) ? buildWorkspaceReviewUrl(workspaceId) : null;
  return reviewUrl === null ? { ...data, workspaceId } : { ...data, workspaceId, reviewUrl };
}

/**
 * The same line under its own heading, the way every other subject in
 * `CARD_AUTHORING_GUIDE` is filed, so the guide does not read the web link as
 * part of its Markdown and LaTeX rules. Derived rather than folded into
 * `CARD_WEB_URL_LINES` so a deployment without a usable app origin leaves no
 * dangling heading, and so the chat's own card-authoring section
 * (`buildCardRulesSection` in `apps/backend/src/chat/shared.ts`) keeps paying
 * for the sentence alone.
 */
const CARD_WEB_URL_GUIDE_LINES: ReadonlyArray<string> =
  CARD_WEB_URL_LINES.length === 0 ? [] : ["Card web link:", ...CARD_WEB_URL_LINES];

export const CARD_AUTHORING_GUIDE = [
  "Card authoring guide.",
  FRONT_BACK_CONTRACT,
  "Back side:",
  ...CARD_BACK_SIDE_RULE_LINES,
  "Supplied material:",
  ...CARD_SUPPLIED_MATERIAL_RULE_LINES,
  "Tags:",
  ...CARD_TAGGING_RULE_LINES,
  "Duplicate check before any creation:",
  ...CARD_DUPLICATE_CHECK_RULE_LINES,
  "Card style alignment:",
  ...CARD_STYLE_ALIGNMENT_RULE_LINES,
  "Managed images already in card text:",
  ...CARD_MANAGED_IMAGE_RULE_LINES,
  "Read the card_images guide to add an image or use a guarded update.",
  "Markdown and LaTeX:",
  CARD_AUTHORING_CONTRACT,
  `Example: ${CARD_AUTHORING_TOOL_CALL_EXAMPLE}`,
  ...CARD_WEB_URL_GUIDE_LINES,
].join("\n");

/**
 * The database time budget quoted below is the one enforced in
 * `apps/backend/src/aiTools/agentSql/databaseTimeBudget.ts`. Everything this
 * guide says about it is derived from that module and has to stay aligned with
 * it: the seconds, the QUERY_TIME_LIMIT_EXCEEDED code, the cost model that
 * follows rows touched rather than the caller's statement count, and the claim
 * that a batch at both caps ends in that error instead of landing.
 *
 * The recovery rules below key on `error.code` and name no HTTP status, because
 * a failed call returns an `error` object carrying only `code`, `message` and
 * `details`: a reader of this guide never sees the status an error was raised
 * with. The per-code remediation text from `createAgentRemediationInstructions`
 * (apps/backend/src/aiTools/toolContract/remediationInstructions.ts) reaches
 * the model next to this guide, inside `error.message` on MCP and the chat and
 * as `instructions` on REST, so the recovery rules below are kept consistent
 * with it. What each rule prescribes comes from the
 * write path's own failure sites. Every rejection `runSqlExecute` can raise -
 * from `parseSqlBatch` before the transaction opens, or from the mutation
 * executors inside it - leaves a never-opened or rolled-back transaction, so
 * nothing lands and the remedy is to fix the sql string; a spent budget cancels
 * the statement and takes its transaction down with it (databaseTimeBudget.ts),
 * so nothing lands there either and the remedy is a smaller batch; and a
 * transient failure at COMMIT becomes DATABASE_COMMIT_OUTCOME_UNKNOWN rather
 * than a rollback (`toDatabaseCommitBoundaryError` in
 * apps/backend/src/database/transient.ts), the one outcome that has to be read
 * back instead of retried, which is why it is stated first.
 *
 * No recommended batch size is named, because that module's numbers do not
 * support one: it records the 15 s budget, an 80 ms median execution, a
 * five-statement batch that took 17.0 s before the budget existed, and a cost
 * model counted in executor round trips (four per affected row on the mutation
 * path) rather than in time per row. That yields an upper bound already known
 * to fail and no per-row latency to divide the budget by, so the guide turns
 * the caps into ceilings and has the agent size batches from its own observed
 * call times instead.
 */
const BULK_AUTHORING_PLANNING_LINES = [
  "Bulk authoring guide.",
  "Verify any facts or translations you add before saving. Prefer fewer accurate cards.",
  SQL_BULK_WRITE_SPLIT_DESCRIPTION,
  SQL_BATCH_ATOMICITY_DESCRIPTION,
  "One sql_execute call also gets 15 seconds of database time; spending it fails with QUERY_TIME_LIMIT_EXCEEDED and cancels the transaction, so nothing lands.",
  `That time follows rows touched, not statements, so the ${MAX_SQL_RECORD_LIMIT}-row and ${MAX_SQL_BATCH_STATEMENT_COUNT}-statement caps are ceilings, not targets: a batch at both caps ends in that error instead of landing.`,
  `Plan the split before the first write: N cards need at least ceil(N / ${MAX_SQL_RECORD_LIMIT}) statements. Start with a small batch and grow the next one only while the observed call time leaves clear headroom under 15 seconds; an observed call also includes work outside the budget, so this errs toward smaller batches on purpose. The first call may carry cold start, so if it stands out, judge growth from the calls after it.`,
  "Save each batch as soon as it is ready; never draft the whole job before the first write: a run can stop at any time, and only committed batches survive.",
];
const UNKEYED_BULK_AUTHORING_LINES = [
  "Resume a stopped job by reading back what landed, then write only the rest.",
  "Keep each batch meaningful on its own and never split one logical card across two batches.",
  "Run any SELECT in its own sql_query call before or after the write batch.",
  "An error does not always mean the batch rolled back, so read error.code before you retry.",
  "When the outcome is unknown - a DATABASE_COMMIT_OUTCOME_UNKNOWN error, or a run interrupted before you saw a result - the batch may already have committed: never re-send it blindly; SELECT what applied, then send only the missing rows.",
  "On QUERY_TIME_LIMIT_EXCEEDED nothing landed: retry the same rows in a smaller batch, never the same batch unchanged.",
  "On QUERY_INVALID_SQL or QUERY_UNSUPPORTED_SYNTAX nothing landed: fix the sql string; a smaller batch helps only when the rejection was one of the size caps.",
  "card_id is server-generated and INSERT rejects it: read back by the tags or front_text values you wrote, and keep the ids each INSERT returns.",
  "A successful write (ok true) with data.rowsOmitted true landed and only its returned rows were dropped; one cut short with top-level truncated true landed too and keeps in data only workspaceId, reviewUrl and the affected counts, the rest cut in dataPreview: never resend it; SELECT the ids back, or a count when what landed is unclear.",
  "When bulk updating or deleting, the card ids are the resume handle: keep the list you are working through and read back which already changed.",
  "Verify the finished job with a read-back SELECT that counts the rows you intended to write.",
  "RETURNING is enough for a small batch; use a separate SELECT when the returned text would be large.",
];

export const BULK_AUTHORING_GUIDE = [...BULK_AUTHORING_PLANNING_LINES, ...UNKEYED_BULK_AUTHORING_LINES].join("\n");

export const CHAT_BULK_AUTHORING_GUIDE = [
  ...BULK_AUTHORING_PLANNING_LINES,
  "For multi-batch writes to this chat's open workspace, use the keyed sandbox SQL procedure in the system prompt. Save each batch's key and exact SQL under /work in a completed command before sending it.",
  "After a lost result or DATABASE_COMMIT_OUTCOME_UNKNOWN, resume from the confirmed /work checkpoint. Follow the system prompt's receipt procedure to check or retry each saved batch.",
  "A keyed batch returns counts only. Omit RETURNING and run any SELECT separately. Change or split a batch only when all its attempts are known to have failed before commit.",
  "For writes sent without a batch key, follow these rules:",
  ...UNKEYED_BULK_AUTHORING_LINES,
].join("\n");

const APP_PRACTICE_OPTION =
  "For unlimited repeats without changing the normal schedule or erasing history, choose Review → … → Practice in the app and close the panel with ×.";

const LATER_GUIDANCE =
  "In the app, tap Later once before revealing the answer to postpone a card without grading it or extending the streak.";

const START_PRACTICE_GUIDANCE = "Only the learner can start Practice in the app.";
const REVIEW_AVAILABILITY_GUIDANCE =
  `${LATER_GUIDANCE} Check availability with next_review_card because raw SQL due_at does not reflect personal holds.`;
const APP_REVIEW_GUIDANCE = [START_PRACTICE_GUIDANCE, REVIEW_AVAILABILITY_GUIDANCE].join("\n");

const REVIEW_MODE_GUIDANCE = [
  `Use submit_review only for a real grade on a card from next_review_card. Keep conversational quizzes ungraded. Read saved cards with sql_query for these quizzes and never call submit_review. ${START_PRACTICE_GUIDANCE}`,
  REVIEW_AVAILABILITY_GUIDANCE,
].join("\n");

const CHAT_REVIEW_MODE_GUIDANCE = [
  "If the user explicitly asks to save ratings or change the schedule as part of studying, use scheduled Review and start with a fresh question before saving a rating.",
  "Otherwise, for a quiz, practice or exercises in chat, start with one ungraded question. Use the requested material or read saved cards with sql_query. Wait for the learner's answer, then give feedback. Keep the quiz read-only and never call submit_review.",
].join("\n");

export const CHAT_STUDY_MODE_GUIDANCE = [
  CHAT_REVIEW_MODE_GUIDANCE,
  "For scheduled Review, read get_guide(review_flow).",
  "For other requests to learn or prepare from new material, turn it into saved cards (get_guide(card_authoring)) and offer to study them.",
].join("\n");

function buildStudyGuide(studyModeGuidance: string, appReviewGuidance: string): string {
  return [
    "Study guide.",
    `${NIBOMO_APP_CLAUSE}; the user's workspaces and cards are the same on every client and in every connected AI assistant.`,
    "In normal Review the user sees a saved card's front, recalls the answer, reveals the back and grades the recall Again, Hard, Good or Easy. The FSRS scheduler decides when the card returns, sooner after a miss and later after each good recall. Only saved cards are scheduled.",
    studyModeGuidance,
    "When the user wants cards only in the chat, say once that such cards are not scheduled, then do what they asked.",
    "When next_review_card returns card:null, say nothing is due in that selection and give nextDueAt in the user's timezone or say none is scheduled if null. Stop fetching and offer to add cards or give an ungraded quiz.",
    `For exam prep, extra practice or an empty Review queue, offer Practice even when nothing is due. ${APP_PRACTICE_OPTION}`,
    "Practice uses the same four grades with its own timing. If no card is ready, Practice can show the next one early. Even cards graded Good or Easy come back. Practice grades count toward the same daily streak and earn no public Reviews points. Mention Advanced only when the user wants to adjust timing.",
    appReviewGuidance,
    "Pointing to cards: give a single card's web link (pattern in get_guide(card_authoring)); for a set, name its tag or deck, which the user finds in the app's Cards list and can study in Review.",
  ].join("\n");
}

export const STUDY_GUIDE = buildStudyGuide([
  "Turn new study material into saved cards (get_guide(card_authoring)). Offer scheduled reviews in the app or here with next_review_card, reveal_answer and submit_review (get_guide(review_flow)). Never invent manual repetition schedules or send the user to other apps.",
  "Explain this in a sentence or two in the user's terms (cards, Review, grades) unless they ask for more, and suggest a short Review of whatever is due each day. Do not answer a study request with long chat text that belongs on cards.",
].join("\n"), REVIEW_MODE_GUIDANCE);

export const CHAT_STUDY_GUIDE = buildStudyGuide(CHAT_STUDY_MODE_GUIDANCE, APP_REVIEW_GUIDANCE);

const REVIEW_FLOW_GUIDANCE = "For exam prep or an empty queue, also offer Practice in the app (get_guide(study)). Use the following loop only for scheduled reviews.";

export const REVIEW_FLOW_GUIDE = [
  REVIEW_MODE_GUIDANCE,
  REVIEW_FLOW_GUIDANCE,
  REVIEW_FLOW_INSTRUCTIONS,
].join("\n\n");

export const CHAT_REVIEW_FLOW_GUIDE = [
  CHAT_REVIEW_MODE_GUIDANCE,
  APP_REVIEW_GUIDANCE,
  REVIEW_FLOW_GUIDANCE,
  REVIEW_FLOW_INSTRUCTIONS,
].join("\n\n");

export const CARD_IMAGES_GUIDE_TOPIC = "card_images";

const CARD_IMAGES_GUIDE = [
  "Save an image and attach it to a card.",
  `Choose the target workspace before saving the image. Use the same workspace for the SQL write. Image inputs are JPEG, PNG or WebP up to ${maximumImageIngestionOriginalBytes} bytes. A ready result gives mediaAssetId, stored mimeType and stored sizeBytes.`,
  "Choose the upload_media option your client lists.",
  "- If upload_media marks file with x-mcp-file, give the image to the client host for File Transfers. On upload_required, the host sends the prescribed PUT and replays upload_media with the original arguments and requestState.",
  "- ChatGPT over MCP: pass the actual host-provided file object as file. It carries a temporary download_url and file_id, with optional mime_type and file_name. If the link expires, ask the host for a fresh file reference.",
  "- MCP or built-in chat: pass url to import an image from a public HTTPS download URL. Use the direct image URL and preserve its query if it is signed. Nibomo fetches it without browser credentials.",
  "- For a local file when upload_media lists begin, send begin with mimeType, sizeBytes, and the 64-character hexadecimal SHA-256 of the exact file. PUT the raw file to upload.url with every upload.headers entry before upload.expiresAt. Use this signed URL only as an upload target. After PUT succeeds, pass the returned sessionId as complete. To close an unused session, pass its sessionId as abort.",
  "- Built-in chat: pass attachmentPath with the image's /files/ path from this conversation. The server reads the existing attachment directly.",
  "Treat both signed PUT targets and temporary source URLs as credentials. Keep them out of card text and replies. Agent REST clients can use the existing direct image ingestion route from discovery and use its returned mediaAssetId in the same SQL flow.",
  "When recovering a manual signed upload, use the same connection, workspace and sessionId for completion retries. For IMAGE_UPLOAD_SESSION_PUT_REQUIRED, send the PUT if it was never attempted. If the PUT succeeded or may have reached storage, retry complete with the same session first. Report a repeated refusal after a confirmed PUT. On a transient or unconfirmed completion, retry complete without sending the file again. Begin a new session if the original expires before completion or was aborted. A committed completion can be replayed to retrieve its result.",
  "For a source download failure, use a fresh working HTTPS link or the original image. If the server cannot confirm whether a direct import committed, report the uncertainty before importing it again.",
  "In card text, use ![Description](fcasset:<mediaAssetId>) with the ready image ID and descriptive alt text. The app renders that Markdown image on the card side where you write it.",
  "New card: INSERT INTO cards (front_text, back_text, tags) VALUES ('What are the stages of the water cycle?', '![Water cycle diagram](fcasset:<mediaAssetId>)', ('existing-tag')) RETURNING card_id, card_version",
  "Existing card: first SELECT card_id, card_version, front_text, back_text FROM cards WHERE card_id = '<card_id>'. Merge the image into the current side and preserve existing content and managed image markers.",
  "Guard the exact card and version: UPDATE cards SET back_text = '<merged Markdown>' WHERE card_id = '<card_id>' AND card_version = '<card_version>' RETURNING card_id, card_version. SELECT and RETURNING wildcards omit card_version. Name it explicitly.",
  "On CARD_VERSION_REQUIRED, read card_version and guard the update. On CARD_VERSION_CONFLICT, reread and merge again before retrying. On CARD_IMAGE_NOT_READY, use a ready image from the same workspace. On CARD_PENDING_IMAGE_CONFLICT, wait for the pending image to settle and reread the side before editing.",
].join("\n");

export const PRODUCT_CAPABILITIES_GUIDE_TOPIC = "product_capabilities";

const PRODUCT_CAPABILITIES_GUIDE = [
  "Nibomo product capabilities guide.",
  `The Nibomo AI chat upload API accepts files with the extensions ${supportedChatFileExtensions.map((extension) => `.${extension}`).join(", ")}, and images of type ${supportedChatImageMediaTypes.join(", ")} directly.`,
  "On the web, the chat attachment picker converts HEIC and HEIF images to JPEG before upload.",
  "For unsupported PowerPoint slides (.ppt or .pptx), tell the user to export the slides as a PDF and attach the PDF to Nibomo chat.",
  `If custom MCP connectors are available in ChatGPT or another assistant, add https://mcp.nibomo.com/mcp as a custom connector for hosted Nibomo. When prompted, sign in to Nibomo and authorize access in the browser. Link to the official setup guide at ${NIBOMO_MCP_SETUP_URL}.`,
  `For scripts, GET https://api.nibomo.com/v1/ for Agent REST API discovery. Request and verify a one-time email code to obtain a long-lived Nibomo API key. Link to the official authentication steps at ${NIBOMO_API_REFERENCE_URL}#authentication-bootstrap and keep the API key out of chat.`,
  "To hear card text on iPhone, iPad, Mac, Android or web, open Review and tap or click the speaker on the card side you want to hear. Reveal the answer first to hear the back. Playback depends on the voices available on the device or browser.",
  "For requests to hear card text in Nibomo AI chat or receive an audio file, point to the Review speaker for playback.",
].join("\n");

export const APP_HELP_GUIDE_TOPIC = "app_help";

const APP_HELP_GUIDE = [
  "Library groups Cards, Tags and Decks, which may also appear in the sidebar. Use Review to study, Progress for study stats, AI (AI chat on web) to chat and Settings for app and workspace controls.",
  LATER_GUIDANCE,
  `For a reset request, first suggest Practice in one sentence, then explain the requested reset. ${APP_PRACTICE_OPTION}`,
  "To reset progress, sign in and use a linked cloud workspace you own as its only member. Find Reset study progress on the screen for the intended scope.",
  "- One card — Library → Cards → open the card editor.",
  "- One tag — Library → Tags → select the tag.",
  "- One deck — Library → Decks → edit the saved deck. Save any changes to its rules first.",
  "- Current workspace — Settings → Reset study progress.",
  "The user must reset progress in the app. Tell them to check the affected cards and follow the on-screen confirmation. The cards stay in the workspace, and their study progress resets wherever those cards appear. Never delete or recreate cards as a workaround.",
].join("\n");

export const GUIDE_TOPICS = Object.freeze([
  "study",
  "sql_dialect",
  "card_authoring",
  "bulk_authoring",
  "review_flow",
  CARD_IMAGES_GUIDE_TOPIC,
  PRODUCT_CAPABILITIES_GUIDE_TOPIC,
  APP_HELP_GUIDE_TOPIC,
] as const);

export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export const GUIDE_BODIES: Readonly<Record<GuideTopic, string>> = Object.freeze({
  study: STUDY_GUIDE,
  sql_dialect: SQL_DIALECT_GUIDE,
  card_authoring: CARD_AUTHORING_GUIDE,
  bulk_authoring: BULK_AUTHORING_GUIDE,
  review_flow: REVIEW_FLOW_GUIDE,
  [CARD_IMAGES_GUIDE_TOPIC]: CARD_IMAGES_GUIDE,
  [PRODUCT_CAPABILITIES_GUIDE_TOPIC]: PRODUCT_CAPABILITIES_GUIDE,
  [APP_HELP_GUIDE_TOPIC]: APP_HELP_GUIDE,
});

/**
 * One short "what this topic covers" phrase per guide, so a surface that has to
 * list the topics renders them from here instead of spelling the names out
 * again: the `Record<GuideTopic, string>` makes adding, removing, or renaming a
 * topic a type error at this map rather than stale prose somewhere else. Each
 * value reads as the tail of `<topic> for <description>`.
 */
export const GUIDE_TOPIC_DESCRIPTIONS: Readonly<Record<GuideTopic, string>> = Object.freeze({
  study: "how studying works, how to explain it, and what to do when nothing is due",
  sql_dialect: "the full grammar, limits, and examples",
  card_authoring: "the card side contract, tags, duplicate checks, matching the user's existing card style, preserving images already in card text, Markdown and LaTeX formatting, and where a card lives on the web",
  bulk_authoring: "splitting and verifying a large write job",
  review_flow: "the review and rating loop",
  [CARD_IMAGES_GUIDE_TOPIC]: "uploading images and using them on cards",
  [PRODUCT_CAPABILITIES_GUIDE_TOPIC]: "attachment support, card audio, MCP setup and Agent API keys",
  [APP_HELP_GUIDE_TOPIC]: "Nibomo navigation, settings and manual progress resets",
});

/** How the REST guide route in `apps/backend/src/routes/agent.ts` frames a returned guide body. */
export const GET_GUIDE_RESULT_INSTRUCTIONS =
  "This is reference material for you, not text to show the user and not card content. Apply it for the rest of this task, and call get_guide again with another topic when you need a different area.";
