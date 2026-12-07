import { readFileSync } from 'node:fs';

function readInput() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const input = readInput();
const args = input?.toolCall?.args ?? {};
const cmd = typeof args.CommandLine === 'string' ? args.CommandLine : '';
const bypassSandbox = args.BypassSandbox === true;

// 1. Hard blocks (always deny)
if (/\bprisma\s+migrate\b/i.test(cmd)) {
  emit({
    decision: 'deny',
    reason:
      'Blocked by Ticketbox policy: never run `prisma migrate`. Create SQL migrations in database/migrations/ and run `pnpm db:migrate` (see .agents/skills/new-migration/SKILL.md).',
  });
  process.exit(0);
}

if (/\bgit\s+(push\b[^\n]*(\s--force\b|\s-f\b)|reset\s+--hard\b)/i.test(cmd)) {
  emit({
    decision: 'deny',
    reason:
      'Blocked by Ticketbox policy: destructive git history commands (`push --force`, `reset --hard`) must be run manually by the developer.',
  });
  process.exit(0);
}

// 2. Always prompt explicitly for DB-mutating or destructive operations (AGENTS.md Rule 2.15)
if (/\bdocker\s+compose\b[^\n]*\bdown\b[^\n]*(\s-v\b|\s--volumes\b)/i.test(cmd)) {
  emit({
    decision: 'force_ask',
    reason: 'Wiping Docker volumes deletes all PostgreSQL/Redis data. Explicit confirmation required.',
  });
  process.exit(0);
}

if (
  /\bpnpm\b[^\n]*\b(db:migrate|db:rollback|db:seed|test:db|test:booking|test:race|test:chaos)\b/i.test(
    cmd,
  )
) {
  emit({
    decision: 'force_ask',
    reason: 'AGENTS.md Rule 2.15: explicit confirmation required before running DB-mutating commands.',
  });
  process.exit(0);
}

if (/\bpsql\b[^\n]*\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE)\b/i.test(cmd)) {
  emit({
    decision: 'force_ask',
    reason: 'AGENTS.md Rule 2.15: mutating SQL via psql requires explicit user confirmation.',
  });
  process.exit(0);
}

if (/\b(Remove-Item\b[^\n]*-Recurse|rm\s+-rf\b|git\s+clean\s+-f)/i.test(cmd)) {
  emit({
    decision: 'force_ask',
    reason: 'Recursive file deletion requires explicit confirmation.',
  });
  process.exit(0);
}

// 3. Never auto-allow unsandboxed commands; allow normal sandboxed commands smoothly
if (bypassSandbox) {
  emit({
    decision: 'ask',
    reason: 'Unsandboxed command requires user approval.',
  });
  process.exit(0);
}

emit({ decision: 'allow' });
