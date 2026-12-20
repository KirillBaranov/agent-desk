#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { DaemonClient } from '../mcp/daemon-client.js';
import {
  computeBuildStamp,
  getPackageVersion,
  loadConfig,
} from '../shared/config.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, '..');
const rootDir = resolve(distDir, '..');

interface HarnessTarget {
  id: string;
  name: string;
  detected: boolean;
  mcpPath: string;
  skillDir?: string;
  format: 'antigravity' | 'mcpServers' | 'codex-toml';
}

function getHarnessTargets(): HarnessTarget[] {
  const home = homedir();
  const appSupport = join(home, 'Library', 'Application Support');
  const claudeDesktopDir =
    process.platform === 'darwin'
      ? join(appSupport, 'Claude')
      : process.platform === 'win32'
        ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude')
        : join(home, '.config', 'Claude');

  return [
    {
      id: 'antigravity',
      name: 'Antigravity',
      detected: existsSync(join(home, '.gemini', 'config')),
      mcpPath: join(home, '.gemini', 'config', 'plugins', 'agent-desk', 'mcp_config.json'),
      skillDir: join(home, '.gemini', 'config', 'plugins', 'agent-desk', 'skills', 'agent-desk'),
      format: 'antigravity',
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      detected: existsSync(join(home, '.claude')),
      mcpPath: join(home, '.claude.json'),
      skillDir: join(home, '.claude', 'skills', 'agent-desk'),
      format: 'mcpServers',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      detected: existsSync(join(home, '.cursor')),
      mcpPath: join(home, '.cursor', 'mcp.json'),
      skillDir: join(home, '.cursor', 'skills', 'agent-desk'),
      format: 'mcpServers',
    },
    {
      id: 'codex',
      name: 'Codex',
      detected: existsSync(join(home, '.codex')),
      mcpPath: join(home, '.codex', 'config.toml'),
      skillDir: join(home, '.codex', 'skills', 'agent-desk'),
      format: 'codex-toml',
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      detected: existsSync(join(home, '.gemini')),
      mcpPath: join(home, '.gemini', 'settings.json'),
      skillDir: join(home, '.gemini', 'skills', 'agent-desk'),
      format: 'mcpServers',
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      detected: existsSync(join(home, '.codeium', 'windsurf')),
      mcpPath: join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      format: 'mcpServers',
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      detected: existsSync(claudeDesktopDir),
      mcpPath: join(claudeDesktopDir, 'claude_desktop_config.json'),
      format: 'mcpServers',
    },
  ];
}

function getPortableMcpEntry(): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [resolve(distDir, 'mcp', 'index.js')],
  };
}

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

async function checkCuaDriver(binPath: string): Promise<{
  installed: boolean;
  accessibility?: boolean;
  screenRecording?: boolean;
  hint?: string;
}> {
  if (process.platform !== 'darwin') {
    return {
      installed: false,
      hint: 'Desktop control requires macOS with cua-driver; browser sessions work on all platforms.',
    };
  }
  if (!existsSync(binPath)) {
    return {
      installed: false,
      hint: 'Install with: curl -fsSL https://cua.ai/driver/install.sh | bash',
    };
  }
  try {
    const { stdout } = await execFileAsync(binPath, ['permissions', 'status'], {
      timeout: 5000,
    });
    const lower = stdout.toLowerCase();
    const accessibility =
      lower.includes('accessibility: granted') || lower.includes('accessibility": true')
        ? true
        : lower.includes('accessibility: denied') || lower.includes('accessibility": false')
          ? false
          : undefined;
    const screenRecording =
      lower.includes('screen_recording": true') || lower.includes('screen recording: granted')
        ? true
        : lower.includes('screen_recording": false') || lower.includes('screen recording: denied')
          ? false
          : undefined;
    return {
      installed: true,
      accessibility,
      screenRecording,
      ...(accessibility === false || screenRecording === false
        ? { hint: 'Grant macOS TCC permissions: cua-driver permissions grant' }
        : {}),
    };
  } catch {
    return {
      installed: true,
      hint: 'Could not query TCC status via CLI; run: cua-driver permissions status',
    };
  }
}

async function backupFile(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.bak.${ts}`;
  await copyFile(filePath, backupPath);
  return backupPath;
}

async function linkSkill(
  skillSrc: string,
  skillDest: string,
): Promise<'linked' | 'updated' | 'skipped'> {
  try {
    const st = await lstat(skillDest);
    if (st.isSymbolicLink()) {
      await unlink(skillDest);
      await symlink(skillSrc, skillDest);
      return 'updated';
    }
    return 'skipped';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return 'skipped';
    }
    await mkdir(dirname(skillDest), { recursive: true });
    await symlink(skillSrc, skillDest);
    return 'linked';
  }
}

async function runDoctor(args: string[]): Promise<void> {
  const jsonMode = args.includes('--json');
  const config = loadConfig();
  const client = new DaemonClient(config);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const distFiles = [
    join(distDir, 'daemon', 'index.js'),
    join(distDir, 'mcp', 'index.js'),
    join(distDir, 'observer.html'),
    join(distDir, 'card.html'),
  ];
  const distOk = distFiles.every((f) => existsSync(f));

  let browserExe = '';
  let browserOk = false;
  try {
    browserExe = chromium.executablePath();
    browserOk = Boolean(browserExe && existsSync(browserExe));
  } catch {
    browserOk = false;
  }

  const cua = await checkCuaDriver(config.cuaDriverBin);
  const health = await client.getHealth();
  const localBuildStamp = computeBuildStamp(distDir);
  const version = getPackageVersion(distDir);

  let tokenPerms: string | null = null;
  let tokenPresent = false;
  if (existsSync(config.tokenPath)) {
    tokenPresent = true;
    const st = await stat(config.tokenPath).catch(() => null);
    if (st) tokenPerms = formatMode(st.mode);
  }

  let dataDirPerms: string | null = null;
  if (existsSync(config.dataDir)) {
    const st = await stat(config.dataDir).catch(() => null);
    if (st) dataDirPerms = formatMode(st.mode);
  }

  const canonicalSkillDir = join(homedir(), '.agents', 'skills', 'agent-desk');
  const canonicalSkillInstalled = existsSync(join(canonicalSkillDir, 'SKILL.md'));

  const harnesses = getHarnessTargets().map((t) => ({
    id: t.id,
    name: t.name,
    detected: t.detected,
    mcpPath: t.mcpPath,
    skillDir: t.skillDir ?? null,
    skillInstalled: t.skillDir ? existsSync(join(t.skillDir, 'SKILL.md')) : null,
  }));

  const report = {
    ok: nodeMajor >= 20 && distOk && browserOk,
    version,
    buildStamp: localBuildStamp,
    node: { version: process.version, ok: nodeMajor >= 20 },
    platform: process.platform,
    dist: { ok: distOk, dir: distDir },
    browser: { ok: browserOk, executablePath: browserExe || null },
    desktop: cua,
    security: {
      dataDir: config.dataDir,
      dataDirPerms,
      tokenPresent,
      tokenPerms,
      tokenPermsOk: !tokenPresent || tokenPerms === '0600',
      allowedOrigins: config.allowedOrigins,
    },
    daemon: {
      running: Boolean(health),
      baseUrl: client.baseUrl,
      pid: health?.pid ?? null,
      version: health?.version ?? null,
      buildStamp: health?.buildStamp ?? null,
      stale: Boolean(health?.buildStamp && health.buildStamp !== localBuildStamp),
      sessionsCount: health?.sessionsCount ?? 0,
    },
    canonicalSkillDir,
    canonicalSkillInstalled,
    harnesses,
  };

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const mark = (ok: boolean | undefined) => (ok === true ? 'OK' : ok === false ? 'MISSING' : 'INFO');
  console.log(`Agent Desk v${version} — doctor\n`);
  console.log(`- Node.js: ${process.version} [${mark(report.node.ok)}]`);
  console.log(`- Platform: ${process.platform}`);
  console.log(`- Built artifacts: ${distDir} [${mark(distOk)}]`);
  console.log(`- Playwright Chromium: ${browserOk ? browserExe : 'not installed'} [${mark(browserOk)}]`);
  if (!browserOk) console.log('  Hint: run `npx playwright install chromium` or `agent-desk setup --install-browser`');
  console.log(`- Desktop driver (cua-driver): ${cua.installed ? config.cuaDriverBin : 'not installed'} [${mark(cua.installed)}]`);
  if (cua.accessibility !== undefined || cua.screenRecording !== undefined) {
    console.log(`  macOS TCC: accessibility=${cua.accessibility ?? '?'}, screenRecording=${cua.screenRecording ?? '?'}`);
  }
  if (cua.hint) console.log(`  Hint: ${cua.hint}`);
  console.log(
    `- Localhost security: dataDir=${dataDirPerms ?? 'absent'}, auth-token=${tokenPresent ? `${tokenPerms} (${report.security.tokenPermsOk ? 'private' : 'FIX TO 0600'})` : 'created on start'}`,
  );
  console.log(
    `- Daemon: ${health ? `running (pid=${health.pid}, port=${health.port}, sessions=${health.sessionsCount ?? 0}${report.daemon.stale ? ', STALE BUILD' : ''})` : 'stopped'}`,
  );
  console.log('\nDetected harnesses:');
  for (const h of harnesses) {
    if (!h.detected) continue;
    const skillTag =
      h.skillInstalled === null
        ? ''
        : ` [skill=${h.skillInstalled ? 'OK' : 'missing'}]`;
    console.log(`  - ${h.name}: ${h.mcpPath}${skillTag}`);
  }
  console.log(
    `  - Canonical skill (~/.agents/skills/agent-desk): ${canonicalSkillInstalled ? 'OK' : 'not linked'}`,
  );
}

async function runSetup(args: string[]): Promise<void> {
  const apply = args.includes('--apply');
  const installBrowser = args.includes('--install-browser');
  const harnessesFlag = args.find((a) => a.startsWith('--harnesses='))?.split('=')[1] ?? 'all';
  const selectedIds =
    harnessesFlag === 'none'
      ? new Set<string>()
      : harnessesFlag === 'all'
        ? null
        : new Set(harnessesFlag.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(config.profilesDir, { recursive: true, mode: 0o700 });
  await mkdir(config.downloadsDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700).catch(() => {});
  await chmod(config.profilesDir, 0o700).catch(() => {});
  await chmod(config.downloadsDir, 0o700).catch(() => {});

  console.log(`Agent Desk setup (${apply ? 'APPLY' : 'DRY-RUN'})\n`);
  console.log(`- Ensured private data dirs (0700): ${config.dataDir}`);

  let browserOk = false;
  try {
    browserOk = existsSync(chromium.executablePath());
  } catch {
    browserOk = false;
  }

  if (!browserOk && installBrowser) {
    console.log('- Installing Playwright Chromium...');
    const res = spawnSync('npx', ['playwright', 'install', 'chromium'], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    browserOk = res.status === 0;
  }
  console.log(`- Playwright Chromium: ${browserOk ? 'ready' : 'missing (run with --install-browser)'}`);

  const cua = await checkCuaDriver(config.cuaDriverBin);
  if (process.platform === 'darwin') {
    console.log(`- cua-driver: ${cua.installed ? 'installed' : 'missing'}${cua.hint ? ` — ${cua.hint}` : ''}`);
  } else {
    console.log(`- Desktop driver: skipped on ${process.platform} (browser-only mode)`);
  }

  const entry = getPortableMcpEntry();
  const skillSrc = resolve(rootDir, 'skills', 'agent-desk');
  const targets = getHarnessTargets().filter((t) => {
    if (!t.detected) return false;
    if (selectedIds === null) return true;
    return selectedIds.has(t.id);
  });

  console.log('\nHarness wiring:');
  if (targets.length === 0) {
    console.log('  (no matching harnesses selected)');
  }

  for (const t of targets) {
    console.log(`- ${t.name}: ${t.mcpPath}`);
    if (t.format === 'antigravity') {
      const pluginDir = dirname(t.mcpPath);
      const pluginJsonPath = join(pluginDir, 'plugin.json');
      const shimPath = join(pluginDir, 'bin', 'agent-desk-mcp');
      if (apply) {
        await mkdir(dirname(shimPath), { recursive: true });
        if (existsSync(pluginJsonPath)) await backupFile(pluginJsonPath);
        await writeFile(
          pluginJsonPath,
          JSON.stringify(
            {
              name: 'agent-desk',
              description:
                'Unified Computer Use + Browser MCP Hub with live Observer preview (MCP App + HTTP/SSE), Focus Arbiter, and macOS Keychain dev login vault.',
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );
        if (existsSync(t.mcpPath)) {
          const backup = await backupFile(t.mcpPath);
          if (backup) console.log(`  Backup: ${backup}`);
        }
        await writeFile(
          t.mcpPath,
          JSON.stringify(
            {
              mcpServers: {
                hub: {
                  command: 'bash',
                  args: ['${PLUGIN_ROOT}/bin/agent-desk-mcp'],
                },
              },
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );
        if (existsSync(shimPath)) await backupFile(shimPath);
        const shim = `#!/usr/bin/env bash\nexec ${JSON.stringify(entry.command)} ${JSON.stringify(entry.args[0])} "$@"\n`;
        await writeFile(shimPath, shim, { encoding: 'utf8', mode: 0o755 });
        await chmod(shimPath, 0o755).catch(() => {});
        if (t.skillDir && existsSync(skillSrc)) {
          const status = await linkSkill(skillSrc, t.skillDir);
          console.log(`  Skill: ${status} (${t.skillDir})`);
        }
        console.log(`  Scaffolded Antigravity plugin: ${pluginDir}`);
        console.log('  Reload plugins/MCP in Antigravity to activate.');
      } else {
        console.log(`  Dry-run plugin dir: ${pluginDir}`);
        console.log('  Files: plugin.json, mcp_config.json, bin/agent-desk-mcp, skills/agent-desk');
        if (t.skillDir) {
          console.log(`  Dry-run skill link: ${t.skillDir} -> ${skillSrc}`);
        }
      }
      continue;
    }

    if (t.format === 'mcpServers') {
      if (apply) {
        await mkdir(dirname(t.mcpPath), { recursive: true });
        const backup = await backupFile(t.mcpPath);
        if (backup) console.log(`  Backup: ${backup}`);
        let json: Record<string, unknown> = {};
        if (existsSync(t.mcpPath)) {
          json = JSON.parse(await readFile(t.mcpPath, 'utf8')) as Record<string, unknown>;
        }
        const servers =
          json.mcpServers && typeof json.mcpServers === 'object'
            ? (json.mcpServers as Record<string, unknown>)
            : {};
        servers['agent-desk'] = entry;
        json.mcpServers = servers;
        await writeFile(t.mcpPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
        if (t.skillDir && existsSync(skillSrc)) {
          const status = await linkSkill(skillSrc, t.skillDir);
          console.log(`  Skill: ${status} (${t.skillDir})`);
        }
        console.log('  Applied.');
      } else {
        console.log(`  Dry-run snippet: "agent-desk": ${JSON.stringify(entry)}`);
        if (t.skillDir) {
          console.log(`  Dry-run skill link: ${t.skillDir} -> ${skillSrc}`);
        }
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
        if (t.skillDir && existsSync(skillSrc)) {
          const status = await linkSkill(skillSrc, t.skillDir);
          console.log(`  Skill: ${status} (${t.skillDir})`);
        }
        console.log('  Applied.');
      } else {
        console.log(`  Dry-run TOML:${snippet.trimEnd().replace(/\n/g, '\n    ')}`);
        if (t.skillDir) {
          console.log(`  Dry-run skill link: ${t.skillDir} -> ${skillSrc}`);
        }
      }
    }
  }

  const canonicalSkillDir = join(homedir(), '.agents', 'skills', 'agent-desk');
  if (existsSync(skillSrc) && (targets.length > 0 || existsSync(join(homedir(), '.agents')))) {
    console.log(`- Canonical skill (cross-agent): ${canonicalSkillDir}`);
    if (apply) {
      const status = await linkSkill(skillSrc, canonicalSkillDir);
      console.log(`  Skill: ${status} (${canonicalSkillDir})`);
    } else {
      console.log(`  Dry-run skill link: ${canonicalSkillDir} -> ${skillSrc}`);
    }
  }

  if (!apply) {
    console.log('\nDry-run only. Re-run with `--apply` to write backups + MCP configs.');
  }
}

async function runUi(args: string[]): Promise<void> {
  const shouldOpen = args.includes('--open');
  const sessionId = args.find((a) => !a.startsWith('--'));
  const client = new DaemonClient(loadConfig());
  await client.ensureRunning();
  const token = await client.readToken(true);
  const path = sessionId ? `/s/${encodeURIComponent(sessionId)}` : '/ui';
  const url = `${client.baseUrl}${path}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  console.log(url);
  if (shouldOpen) {
    const opener =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'cmd'
          : 'xdg-open';
    const openArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    spawnSync(opener, openArgs, { stdio: 'ignore' });
  }
}

function printHelp(): void {
  console.log(`Usage: agent-desk <command> [options]

Commands:
  doctor [--json]                         Check runtime, Chromium, cua-driver, security, daemon & harnesses
  setup [--install-browser] [--harnesses=all|none|a,b] [--apply]
                                          Create private dirs, install browser, wire harness MCP configs (dry-run by default)
  ui [sessionId] [--open]                 Ensure daemon is running and print/open authenticated Observer URL
  status                                  Show daemon health and build stamp
  stop                                    Gracefully stop running daemon
  restart                                 Restart daemon with current build

Quick Help & Troubleshooting:
  - First time? Run \`agent-desk doctor\`, then \`agent-desk setup --apply\`.
  - After connecting a harness, reload MCP servers (Antigravity) or restart your IDE/CLI.
  - HTTP 401 on Observer URLs? Open via \`agent-desk ui --open\` (uses ~/.agent-desk/auth-token).
  - macOS desktop control missing? Install cua-driver and run \`cua-driver permissions grant\`.
  - Docs & custom harness guide: https://github.com/KirillBaranov/agent-desk/blob/main/docs/HARNESS_INTEGRATION.md
`);
}

async function main(): Promise<void> {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const client = new DaemonClient(loadConfig());

  switch (cmd) {
    case 'doctor':
      await runDoctor(rest);
      break;
    case 'setup':
      await runSetup(rest);
      break;
    case 'ui':
      await runUi(rest);
      break;
    case 'status': {
      const health = await client.getHealth();
      console.log(JSON.stringify(health ?? { ok: false, running: false }, null, 2));
      break;
    }
    case 'stop': {
      const stopped = await client.stopIfRunning();
      console.log(stopped ? 'Stopped Agent Desk daemon.' : 'Agent Desk daemon is not running.');
      break;
    }
    case 'restart': {
      await client.stopIfRunning();
      await client.ensureRunning();
      const health = await client.getHealth();
      console.log(`Restarted Agent Desk daemon (pid=${health?.pid}, build=${health?.buildStamp}).`);
      break;
    }
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[agent-desk] error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
