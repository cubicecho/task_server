-- The agent's layer of the system prompt goes, so its text moves onto the tasks that ran on it,
-- ahead of each task's own. A task told what it was told before means three things here: a blank
-- agent prompt was no layer, a task whose own prompt replaced never read the agent's, and the text
-- that is now the lowest of the task's keeps the agent's replace switch.
-- The character class is what JavaScript's trim() strips, which is how the runner reads "blank".
UPDATE "tasks" SET
  "systemPrompt" = CASE
    WHEN "carried"."task" = '' THEN "carried"."agent"
    ELSE "carried"."agent" || E'\n\n' || "carried"."task"
  END,
  "replaceSystemPrompt" = "carried"."agentReplaces"
FROM (
  SELECT
    "t"."id",
    "a"."replaceSystemPrompt" AS "agentReplaces",
    regexp_replace("a"."systemPrompt", "blank"."ends", '', 'g') AS "agent",
    regexp_replace("t"."systemPrompt", "blank"."ends", '', 'g') AS "task"
  FROM "tasks" "t"
  JOIN "agents" "a" ON "a"."id" = "t"."agentId"
  CROSS JOIN (
    SELECT '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$' AS "ends"
  ) "blank"
) "carried"
WHERE "tasks"."id" = "carried"."id"
  AND "carried"."agent" <> ''
  AND NOT ("tasks"."replaceSystemPrompt" AND "carried"."task" <> '');
