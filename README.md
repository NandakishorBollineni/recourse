# Recourse

**The denial recovery desk.** It reads a payer's remittance advice, works the denial queue, drafts the appeal, and refuses to file anything it cannot evidence.

Live: https://recourse-weld.vercel.app
Walkthrough: https://youtu.be/joZFssM9GOE (2:14, narrated, unlisted) or `docs/walkthrough.mp4`
Architecture summary (PDF): `docs/recourse-architecture.pdf`

Built for the Zyrelyx Global AI Hackathon, solo entry, between 29 and 31 December 2026.

---

## The problem, stated narrowly

A US medical billing team gets paid on the remittance advice (the X12 835 file), not on the claim it sent. Every line of that file that does not pay in full is a decision: appeal it, correct the claim, chase the underpayment, move the balance to the patient, or write it off. The decision has a deadline set by the payer contract, the evidence has to exist, and the work is repetitive enough that it sits in a queue for weeks and ages out of the appeal window.

Recourse does the first pass. It is not an autopilot: it produces a decision, a dated deadline, a drafted artifact and an evidence trail, and a biller approves or rejects each one.

## What it actually does

1. **Ingest.** Upload or paste an 835. The parser reads ISA/GS/ST/BPR/TRN/DTM/N1/CLP/CAS/NM1/SVC and keeps the parsed structure on the remittance row, so any number on screen can be traced back to the segment it came from. Re-posting the same bytes is a no-op (content hash).
2. **Match.** Each service line is matched to the claim master by claim number and CPT. The claim master is where the facts the 835 never carries live: provider NPI, authorization number, the clinical-note reference.
3. **Triage.** The CARC/RARC table decides the action, with a contract-rate comparison for CO-45 to separate a real underpayment from a contractual adjustment. Codes the table does not carry, and cases the table sends to a human, go to the model, which picks from a closed action set; its answer is validated before use.
4. **Policy.** Deadline = date of service + the payer's window, from the payer row. Appeal level and required attachments come from the action. This stage is arithmetic and never touches a model.
5. **Draft.** An appeal letter for appeal and underpayment (model-written, prose only), a corrected-claim worksheet for coding/data denials, a disposition note for write-offs and patient responsibility. A `review` decision produces no artifact and goes to a human.
6. **Verify.** Every money amount in the artifact must exist in a stored evidence row. Every `[E#]` citation must resolve. The claim number and denial code must appear. No placeholders may survive. A model cross-check can add failures but never clear one the deterministic checks raised. A failing draft gets one revision, then escalates to a human with the reason.
7. **Human gate.** Approve builds the packet (letter + evidence table, printable). Nothing is submitted to a payer by the software.

## Architecture in one screen

```
835 upload ──▶ intake agent ──▶ remittances / remittance_lines / claims / cases
                                     │
                                     ├─ jobs (Postgres queue, SKIP LOCKED, leases, backoff)
                                     ▼
                   ┌──────────┬──────────┬──────────┬──────────┐
                   │ triage   │ policy   │ draft    │ verify   │
                   │ rules +  │ no model │ model +  │ rules +  │
                   │ model    │          │ template │ model    │
                   └──────────┴──────────┴──────────┴──────────┘
                                     │
                        evidence rows · agent_runs · audit_log (hash-chained)
                                     ▼
                             biller approves ──▶ packet
```

Details, including the failure model, the prompt-injection guard and the audit chain: [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it

```bash
npm install
export DATABASE_URL=postgres://...     # any Postgres 14+
export GROQ_API_KEY=...                # optional: without it the desk runs rules-only
npm run migrate                        # creates the schema (also runs lazily on first request)
npm run seed                           # demo workspace: 4 payers, 9 denials, 3 ERA files
npm run dev                            # http://localhost:3000
```

`npm run smoke` seeds, drains the queue and asserts the invariants (audit chain intact, no amount above the billed amount, every draft traceable, the planted injection caught).

The demo workspace is seeded from `POST /api/seed`. It is synthetic: a fictional group, fictional patients, fictional payer codes.

## API

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/api/seed` | Create or reset the demo workspace |
| POST | `/api/ingest` | Parse an 835, open cases, queue triage |
| POST | `/api/worker` | Drain the queue (`{max}` jobs) |
| GET | `/api/cases`, `/api/cases/:id` | Queue and case detail with evidence, trace, audit |
| POST | `/api/cases/:id/approve` \| `/reject` | Human decision |
| GET | `/api/cases/:id/packet` | Printable appeal packet |
| GET | `/api/metrics`, `/api/jobs`, `/api/security` | Operations |
| GET | `/api/audit`, POST `/api/audit/verify` | Hash-chained log and integrity check |

Auth: `x-api-key` (org key, hashed in the database) or a bearer session from `POST /api/session`. Demo mode issues a session for the seeded workspace; production would put SSO in front of it.

## Honest limits

- **Recovery is a planning estimate.** The weights in `src/agents/triage.js` are the desk's playbook assumptions, not measured outcomes. No benchmark is claimed anywhere.
- **Model quality varies.** If the provider rate-limits or returns unusable JSON, the stage degrades to the deterministic template and `agent_runs.model` says `template`. Nothing silently pretends a model wrote something.
- **One payer policy shape.** Appeal windows, timely-filing limits and attachment lists are data, but real payers differ in ways this table does not model (level two and three appeals, peer-to-peer review, payer-specific forms).
- **No submission integration.** Packets are built for a human to file. There is no clearinghouse or payer-portal connection.
- **Auth is demo-grade.** A signed session for the seeded workspace, one org, no user accounts.

## Third-party components

- Node.js 22 and PostgreSQL (the database, and the queue).
- [`pg`](https://node-postgres.com/) (MIT) — Postgres client.
- Groq's OpenAI-compatible inference API, model `openai/gpt-oss-120b`, for triage of unknown codes, the appeal letter and the verification cross-check. No other model is called.
- Neon hosts the demo Postgres; Vercel hosts the app.

No code was copied from another project. The CARC/RARC table is written from the published X12 code titles, shortened.

## Licence

MIT. See [LICENSE](LICENSE).
