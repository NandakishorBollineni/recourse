// Generated from schema.sql. Kept as a module so the SQL ships inside the
// serverless bundle without relying on file tracing.
module.exports = `-- Recourse schema. Every table carries org_id: the tenant boundary is enforced
-- in the query layer (see src/db.js scoped helpers), not by convention.

create table if not exists orgs (
  id            text primary key,
  name          text not null,
  api_key_hash  text not null,
  created_at    timestamptz not null default now()
);

create table if not exists payers (
  id                 text primary key,
  org_id             text not null references orgs(id),
  name               text not null,
  payer_code         text not null,
  appeal_window_days int  not null default 120,
  timely_filing_days int  not null default 90,
  appeal_address     text,
  notes              text
);

create table if not exists contracts (
  id                    bigserial primary key,
  org_id                text not null references orgs(id),
  payer_id              text not null references payers(id),
  cpt                   text not null,
  contracted_rate_cents int  not null,
  effective_from        date not null,
  unique (org_id, payer_id, cpt, effective_from)
);

create table if not exists claims (
  id            text primary key,
  org_id        text not null references orgs(id),
  claim_number  text not null,
  payer_id      text not null references payers(id),
  patient_ref   text not null,
  dos           date not null,
  cpt           text not null,
  units         int  not null default 1,
  billed_cents  int  not null,
  provider_npi  text,
  auth_number   text,
  note_ref      text,
  created_at    timestamptz not null default now(),
  unique (org_id, claim_number, cpt)
);

create table if not exists remittances (
  id           text primary key,
  org_id       text not null references orgs(id),
  filename     text not null,
  payer_id     text,
  eft_trace    text,
  paid_cents   int  not null default 0,
  raw          text not null,
  content_hash text not null,
  received_at  timestamptz not null default now(),
  unique (org_id, content_hash)
);

create table if not exists remittance_lines (
  id                 text primary key,
  org_id             text not null references orgs(id),
  remittance_id      text not null references remittances(id),
  claim_number       text not null,
  cpt                text not null,
  billed_cents       int  not null,
  paid_cents         int  not null,
  patient_resp_cents int  not null default 0,
  carc               text,
  carc_group         text,
  rarc               text,
  adjustments        jsonb not null default '[]'::jsonb,
  claim_status       text
);

create table if not exists cases (
  id                       text primary key,
  org_id                   text not null references orgs(id),
  claim_id                 text not null references claims(id),
  remittance_line_id       text not null references remittance_lines(id),
  status                   text not null,
  action                   text,
  priority                 int  not null default 3,
  at_risk_cents            int  not null default 0,
  expected_recovery_cents  int  not null default 0,
  deadline                 date,
  confidence               numeric(4,3),
  rationale                text,
  draft_body               text,
  draft_version            int  not null default 0,
  verify_report            jsonb,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (org_id, remittance_line_id)
);

create table if not exists case_evidence (
  id           bigserial primary key,
  org_id       text not null references orgs(id),
  case_id      text not null references cases(id),
  kind         text not null,
  ref          text not null,
  label        text not null,
  value        text not null,
  source_table text not null,
  source_id    text not null
);

create table if not exists agent_runs (
  id         bigserial primary key,
  org_id     text not null references orgs(id),
  case_id    text,
  stage      text not null,
  agent      text not null,
  model      text,
  status     text not null,
  latency_ms int,
  input      jsonb,
  output     jsonb,
  error      text,
  created_at timestamptz not null default now()
);

create table if not exists jobs (
  id              bigserial primary key,
  org_id          text not null references orgs(id),
  case_id         text not null references cases(id),
  stage           text not null,
  status          text not null default 'queued',
  attempts        int  not null default 0,
  max_attempts    int  not null default 4,
  run_after       timestamptz not null default now(),
  lease_until     timestamptz,
  last_error      text,
  idempotency_key text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (idempotency_key)
);

create table if not exists approvals (
  id         bigserial primary key,
  org_id     text not null references orgs(id),
  case_id    text not null references cases(id),
  decision   text not null,
  approver   text not null,
  note       text,
  created_at timestamptz not null default now()
);

create table if not exists appeals (
  id           bigserial primary key,
  org_id       text not null references orgs(id),
  case_id      text not null references cases(id),
  packet_html  text not null,
  amount_cents int  not null,
  status       text not null default 'ready',
  created_at   timestamptz not null default now()
);

create table if not exists security_events (
  id         bigserial primary key,
  org_id     text not null references orgs(id),
  source     text not null,
  pattern    text not null,
  excerpt    text not null,
  action     text not null,
  created_at timestamptz not null default now()
);

create table if not exists audit_log (
  seq        bigserial primary key,
  org_id     text not null,
  actor      text not null,
  action     text not null,
  entity     text not null,
  entity_id  text not null,
  payload    jsonb not null default '{}'::jsonb,
  prev_hash  text not null,
  hash       text not null,
  created_at timestamptz not null default now()
);

create index if not exists cases_org_status on cases (org_id, status, priority, deadline);
create index if not exists jobs_status on jobs (status, run_after);
create index if not exists agent_runs_case on agent_runs (org_id, case_id, created_at);
create index if not exists audit_org_seq on audit_log (org_id, seq);
create index if not exists evidence_case on case_evidence (org_id, case_id);
`;
