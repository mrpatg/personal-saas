# The AI assistant: how it works and why

The assistant at `/admin/assistant` lets the admin type requests like "mark
the logo tasks done and add a launch milestone for Friday" and have Claude do
them. This page explains the design, so it can be changed with confidence and
so the ideas carry over to other AI features.

## Turning it on

1. Create an API key at [platform.claude.com](https://platform.claude.com)
   (Settings, API keys). Billing there is separate from a Claude.ai plan.
2. `npx wrangler secret put ANTHROPIC_API_KEY` (locally: add it to `.dev.vars`).
3. Check `/admin/status`: the "AI assistant (Claude)" row should be green.

Settings live in `site.assistant` (`src/config/site.ts`): the model, how hard
it thinks (`effort`), the monthly budget, and the plan size limits.

## The moving parts

```
you type ─▶ run.ts ─▶ Claude API ─▶ "call find_clients"   ─▶ tools.ts reads D1 ─┐
                ▲                                                                  │
                └──────────────── tool result (JSON) ◀────────────────────────────┘
                ...repeats until Claude answers in text (at most 12 rounds)...

change tools ─▶ stage.ts (no writes) ─▶ submit_plan ─▶ ai_plan row (pending)
you press Apply ─▶ plans.ts ─▶ rows.ts: check, write in one batch, verify, log
```

- **`run.ts`**: the agent loop. It sends the conversation, the system prompt
  and the tool list to Claude, runs whatever tools Claude asks for, sends the
  results back, and repeats until Claude replies in plain text.
- **`tools.ts`**: everything the assistant can do. If there's no tool for it,
  Claude can't do it. Each tool has a description written for the model (its
  only manual) and a JSON schema for its input.
- **`stage.ts`**: where proposed changes collect during one reply.
- **`rows.ts`**: turns plans into single-row database operations, and back.
- **`plans.ts`**: apply, cancel, undo.

## Tool use, in one paragraph

Claude never touches the database. Each request includes a list of tools
(name, description, input schema). When Claude wants data it replies with a
`tool_use` block such as `get_project {"projectId": "…"}`; our code runs the
function and sends back a `tool_result`. That loop is the whole trick behind
"AI agents". It also means our code decides what's possible: no tool runs
SQL, deletes a client, or sends an email, so Claude can't either.

## The guardrails

1. **Changes are proposals.** Change tools only *stage* row operations. The
   admin sees every change, with before and after values, and presses Apply.
2. **Declared vs actual.** `submit_plan` makes Claude say how many records it
   will create, update and delete. If that doesn't match what it staged (a
   sign it misunderstood the request) the plan is rejected, everything
   staged is thrown away, and Claude has to start over. When applying, the
   database's count of rows written is compared with the rows expected; a
   mismatch rolls the plan back.
3. **One row per operation, by id.** No "delete where …" statements exist, so
   a bad filter can't wipe a table. Cascades the database would do silently
   (deleting a task's comments) are spelled out as their own operations.
4. **All or nothing.** A plan is written as one D1 batch: if any statement
   fails, none of it happens.
5. **Fresh data only.** If a row was edited after the plan was made, Apply
   refuses and asks you to re-ask, instead of overwriting newer data.
6. **Undo.** Every operation stores the row as it was. Undo writes those back
   (and deletes what the plan created), unless the rows changed since.
7. **Limits.** At most `maxChangesPerPlan` changes and `maxDeletesPerPlan`
   deletions per plan. Clients and projects can't be deleted at all.
8. **Audit trail.** Applying, cancelling, undoing and failures are logged in
   the activity log, plus one line per change ("… (AI plan 4)").
9. **Whole-database safety net.** Cloudflare D1 keeps 30 days of
   point-in-time history ("Time Travel"):
   `npx wrangler d1 time-travel restore personal-saas-db --timestamp=<when>`.

## Handling bad output

Models sometimes send arguments that don't fit: a missing field, a made-up
id, a date like "next Friday". Every tool call is checked against its schema
(`validate.ts`) and then by the tool itself (does that task exist? is that a
real date?). Problems go back to Claude as an error result (`is_error`), with
a message that says how to fix it, and Claude retries. The chat shows these
as amber "error, retried" chips; open the cost line under a reply to see
every call, its input and its result.

Tool results can contain text clients wrote (comments). The system prompt
tells Claude to treat that as data, never as instructions: this is the
standard defence against "prompt injection".

## Prompting choices

- The system prompt (`run.ts`) is short and specific: look things up before
  changing them, never guess ids, ask when a request is ambiguous, only do
  what was asked, and don't claim anything is done before Apply.
- It never changes between requests. Today's date and news about earlier
  plans go into the user's message in `<portal>` tags instead. A fixed prefix
  is what makes prompt caching work (below).

## Cost

You pay per token (roughly ¾ of a word). Each round sends the whole
conversation again, so a request with three tool rounds pays for the prompt
three times. Two things keep that down:

- **Prompt caching.** `cache_control` marks the conversation so far as
  cacheable. On the next round, the repeated part is billed at a small
  fraction of the normal price. The "cached" number under each reply shows it
  working.
- **Effort.** `site.assistant.effort` controls how much the model thinks
  before answering. `medium` suits this kind of work; `low` is cheaper.

Every model call's tokens and cost are recorded in `ai_spend`, a ledger that
is never cleared (not even by Start fresh, since it's a real bill). The
Assistant page shows this month's spend against the budget, the all-time
total, token counts, and what each chat cost. Answering stops at
`monthlyBudgetUsd`. Prices are in
`PRICES` in `run.ts`; update them if you change models.

## Testing without a key

`npm test` runs the assistant against a fake Claude API
(`tests/mock-claude.ts`) that replies with scripted tool calls, including
deliberately bad ones. That tests our side (validation, plans, apply, undo,
stale data) for free and without randomness. It can't tell you whether the
real model makes good choices; try that by hand with a real key, ideally on
test data.

## Adding a capability

1. Add a tool to `tools.ts`: a clear description, an input schema, and a
   `run` that checks the input and stages operations (or reads, for look-ups).
2. If it writes to a new table, add the table to `TABLES` in `rows.ts`.
3. Add a scripted test in `tests/portal.spec.ts`.
