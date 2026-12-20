import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const home = homedir();
const apply = process.argv.includes('--apply');

const appSupport = join(home, 'Library', 'Application Support');
const claudeDesktopDir =
  process.platform === 'darwin'
    ? join(appSupport, 'Claude')
    : process.platform === 'win32'
      ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude')
      : join(home, '.config', 'Claude');

const skillSrc = resolve(rootDir, 'skills/agent-desk');
const entry = {
  command: process.execPath,
  args: [resolve(rootDir, 'dist/mcp/index.js')],
};

const targets = [
  {
    name: 'Antigravity',
    detected: existsSync(join(home, '.gemini/config')),
    mcpPath: join(home, '.gemini/config/plugins/agent-desk/mcp_config.json'),
    skillDir: join(home, '.gemini/config/plugins/agent-desk/skills/agent-desk'),
    format: 'antigravity',
  },
  {
    name: 'Gemini CLI',
    detected: existsSync(join(home, '.gemini')),
    mcpPath: join(home, '.gemini/settings.json'),
    skillDir: join(home, '.gemini/skills/agent-desk'),
    format: 'mcpServers',
  },
  {
    name: 'Claude Code',
    detected: existsSync(join(home, '.claude')),
    mcpPath: join(home, '.claude.json'),
    skillDir: join(home, '.claude/skills/agent-desk'),
    format: 'mcpServers',
  },
  {
    name: 'Cursor',
    detected: existsSync(join(home, '.cursor')),
    mcpPath: join(home, '.cursor/mcp.json'),
    skillDir: join(home, '.cursor/skills/agent-desk'),
    format: 'mcpServers',
  },
  {
    name: 'Codex',
    detected: existsSync(join(home, '.codex')),
    mcpPath: join(home, '.codex/config.toml'),
    skillDir: join(home, '.codex/skills/agent-desk'),
    format: 'codex-toml',
  },
  {
    name: 'Windsurf',
    detected: existsSync(join(home, '.codeium/windsurf')),
    mcpPath: join(home, '.codeium/windsurf/mcp_config.json'),
    format: 'mcpServers',
  },
  {
    name: 'Claude Desktop',
    detected: existsSync(claudeDesktopDir),
    mcpPath: join(claudeDesktopDir, 'claude_desktop_config.json'),
    format: 'mcpServers',
  },
];

async function backupFile(filePath) {
  if (!existsSync(filePath)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.bak.${ts}`;
  await copyFile(filePath, backupPath);
  return backupPath;
}

console.log(`Agent Desk harness installer (${apply ? 'APPLY' : 'DRY-RUN'})\n`);

for (const t of targets) {
  console.log(`- ${t.name}: ${t.detected ? 'detected' : 'not detected'}`);
  if (!t.detected) continue;

  console.log(`  MCP config: ${t.mcpPath}`);
  if (t.skillDir) {
    console.log(`  Skill link: ${t.skillDir} -> ${skillSrc}`);
  }

  if (t.format === 'antigravity') {
    console.log('  Status: managed via Antigravity plugin (~/.gemini/config/plugins/agent-desk)');
    continue;
  }

  if (t.format === 'mcpServers') {
    if (apply) {
      await mkdir(dirname(t.mcpPath), { recursive: true });
      const backup = await backupFile(t.mcpPath);
      if (backup) console.log(`  Backup: ${backup}`);
      let json = {};
      if (existsSync(t.mcpPath)) {
        json = JSON.parse(await readFile(t.mcpPath, 'utf8'));
      }
      json.mcpServers = json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : {};
      json.mcpServers['agent-desk'] = entry;
      await writeFile(t.mcpPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
      if (t.skillDir && existsSync(skillSrc) && !existsSync(t.skillDir)) {
        await mkdir(dirname(t.skillDir), { recursive: true });
        await symlink(skillSrc, t.skillDir).catch(() => {});
      }
      console.log('  Applied.');
    } else {
      console.log(`  Snippet: "agent-desk": ${JSON.stringify(entry)}`);
    }
  } else if (t.format === 'codex-toml') {
    const snippet = `\n[mcp_servers.agent-desk]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n`;
    if (apply) {
      await mkdir(dirname(t.mcpPath), { recursive: true });
      const current = existsSync(t.mcpPath) ? await readFile(t.mcpPath, 'utf8') : '';
      if (!current.includes('[mcp_servers.agent-desk]')) {
        const backup = await backupFile(t.mcpPath);
        if (backup) console.log(`  Backup: ${backup}`);
        await writeFile(t.mcpPath, current + snippet, 'utf8');
      }
      if (t.skillDir && existsSync(skillSrc) && !existsSync(t.skillDir)) {
        await mkdir(dirname(t.skillDir), { recursive: true });
        await symlink(skillSrc, t.skillDir).catch(() => {});
      }
      console.log('  Applied.');
    } else {
      console.log(`  TOML snippet:${snippet.trimEnd().replace(/\n/g, '\n    ')}`);
    }
  }
}

if (!apply) {
  console.log('\nDry-run only. Re-run with --apply to create backups and write configs.');
}
