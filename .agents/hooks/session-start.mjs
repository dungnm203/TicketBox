import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

try {
  let branch = 'unknown';
  try {
    branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
      .toString('utf8')
      .trim();
  } catch {
    // Ignore if git unavailable
  }

  const tasksPath = path.join(repoRoot, 'docs', 'TASKS.md');
  let activeMilestone = '';
  if (existsSync(tasksPath)) {
    const content = readFileSync(tasksPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const currentLines = [];
    let capturing = false;
    for (const line of lines) {
      if (line.startsWith('## ') && /IN PROGRESS|NEXT/i.test(line)) {
        capturing = true;
        currentLines.push(line);
        continue;
      }
      if (capturing && line.startsWith('## ')) {
        break;
      }
      if (capturing && /^\s*-\s+\[[ /]\]/.test(line)) {
        currentLines.push(line.trim());
      }
    }
    if (currentLines.length > 0) {
      activeMilestone = `\nActive backlog (docs/TASKS.md):\n${currentLines.slice(0, 8).join('\n')}`;
    }
  }

  emit({
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `Ticketbox Workspace Context — Git branch: \`${branch}\`. ` +
            `Project skills available in \`.agents/skills/\` (new-migration, tdd-booking-feature, cap-chaos-lab, benchmark-adr). ` +
            `Check \`docs/TASKS.md\` before starting work and update progress upon completion.${activeMilestone}`,
        },
      },
    ],
  });
} catch {
  emit({});
}
