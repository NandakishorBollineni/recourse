# Architecture

## Shape

A single Node process serves the API and the static console. On Vercel the same router runs as one serverless function (`api/index.js`), so local behaviour and deployed behaviour are the same code path.

```
public/            console (no framework, no build step)
api/index.js       Vercel entry point
server.js          local entry point
src/app.js         router, auth, packet renderer
src/db.js          pool, lazy schema bootstrap, DATE handling
src/x12.js         835 parser
src/rules/carc.js  adjustment code table -> action
src/rules/policy.js deadline, level, packet, priority
src/agents/        intake, triage, policy, draft, verify, recorder
src/queue.js       Postgres queue
src/audit.js       append-only hash chain
src/guard.js       prompt-injection screen for ingested text
src/llm.js         one model door, with rate limits and JSON validation
```

## Why the pipeline is split this way

The four stages have different failure modes, so they are separated by what can go wrong:

| Stage | Deterministic? | Fails by | Consequence |
| --- | --- | --- | --- |
| intake | yes | bad file | nothing is written |
| triage | rules first, model second | wrong action | a biller sees a wrong recommendation, with the reason |
| policy | yes | wrong deadline | an appeal is late, or is not filed |
| draft | model + template | invented fact | the letter is wrong in a way a payer can see |
| verify | rules + model | letting a bad draft through | the desk files something unsupportable |

The model is used where language is the output, and only there. Deadlines, dollars, and the decision to pass are computed in code. That is why `policy` has no model at all and why `verify` fails closed.

## The evidence gate

Every factual row a case depends on is written to `case_evidence` with its source table and source id: the claim number, billed and paid amounts, the adjustment, the date of service, the contracted rate, the authorization, the clinical-note reference, the deadline and the packet list. The draft cites them as `[E1]`, `[E2]`.

`verify` then:

1. extracts every money amount from the artifact and requires each one to match an evidence value or one of the case's computed amounts;
2. requires every `[E#]` to resolve;
3. requires the claim number and the denial code to appear;
4. refuses unresolved `[MISSING: ...]` markers;
5. refuses prohibited claims (guarantees, bad-faith accusations, invented certifications);
6. asks the model to list unsupported sentences, which can only add failures.

A draft that fails once is regenerated with the failure text as feedback. A draft that fails twice becomes `needs_review` with the reason attached. Nothing reaches `awaiting_approval` without passing.

## The queue

`jobs` is a table, not a broker:

- `enqueue` writes `(case_id, stage)` with a unique idempotency key, so a stage can never be queued twice while pending.
- A completed or dead stage can be re-queued (this is how the revision loop works) via `ON CONFLICT ... DO UPDATE ... WHERE status IN ('done','dead')`.
- `claim` takes work with `SELECT ... FOR UPDATE SKIP LOCKED` inside a transaction guarded by an advisory lock per org, sets a 45-second lease, and increments `attempts`.
- `fail` backs off `min(2^attempts * 5, 300)` seconds and dead-letters at `max_attempts`.
- `reapExpired` returns work whose lease expired, which is what makes a killed worker survivable.

## The audit chain

`audit_log` is append-only. Each row stores `prev_hash` and `hash = sha256(prev_hash | actor | action | entity | entity_id | canonical(payload))`. Appends take a per-org advisory lock inside the transaction so two writers cannot claim the same predecessor. `POST /api/audit/verify` walks the chain and reports the first sequence number that fails. Deleting or editing history breaks it.

This is tamper-evident, not tamper-proof: someone with database write access can rewrite the whole chain. It makes silent edits visible, which is the property that matters for an appeal file.

## Prompt injection

Remittances and claim documents are data. Before any of that text is used, `src/guard.js` scans it for instruction patterns (override attempts, role assumption, action directives, exfiltration, prompt-boundary markers). A hit is written to `security_events`, the offending lines are withheld from the model context, and the case is still worked normally. The demo carries a real planted attempt in one fixture so the behaviour is visible: the packet ingests, the case is processed, and the security panel shows the catch.

## Multi-tenancy

Every table carries `org_id`, and every query in `src/app.js` and `src/store.js` filters on the org resolved from the request's credential. The tenant boundary is the credential, not the URL.

## Rate limits and degradation

The demo runs on a free inference tier (10 requests/minute). `src/llm.js` spaces requests, honours `Retry-After`, retries once without JSON mode when a reasoning model truncates its object, and gives up cleanly. When a stage cannot reach the model, it records `status: degraded` with the provider's error and falls back to the template. The UI shows the model per case, so a reviewer can tell which cases were written by a model and which were not.

## What I would do next

- Payer-specific packet formats and a portal submission adapter (with the same human gate).
- Level-two and level-three appeal tracking, and peer-to-peer scheduling.
- A reconciliation stage that closes the loop when the payer reprocesses: the 835 that follows an appeal is the only real measure of recovery, and it is not wired in yet.
- Per-org model budgets and a cost ledger per case.
