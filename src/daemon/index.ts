#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBuildStamp, getPackageVersion, loadConfig } from '../shared/config.js';
import { AgentDeskHub } from './hub.js';
import { createHubHttpServer } from './server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, '..');

async function main(): Promise<void> {
  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(config.profilesDir, { recursive: true, mode: 0o700 });
  await mkdir(config.downloadsDir, { recursive: true, mode: 0o700 });
  await mkdir(config.tracesDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700).catch(() => {});
  await chmod(config.profilesDir, 0o700).catch(() => {});
  await chmod(config.downloadsDir, 0o700).catch(() => {});
  await chmod(config.tracesDir, 0o700).catch(() => {});

  const authToken = randomBytes(32).toString('hex');
  const version = getPackageVersion(distDir);
  const buildStamp = computeBuildStamp(distDir);

  let shutdown = async (_signal: string): Promise<void> => {};

  const hub = new AgentDeskHub(config, {
    authToken,
    version,
    buildStamp,
    onShutdownRequest: () => {
      void shutdown('rpc_shutdown');
    },
  });
  await hub.init();

  const server = createHubHttpServer(hub, { authToken });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  await writeFile(config.tokenPath, `${authToken}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(config.tokenPath, 0o600).catch(() => {});
  await writeFile(config.pidPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  console.error(
    `[agent-desk-daemon] listening on http://${config.host}:${config.port} (pid=${process.pid}, build=${buildStamp})`,
  );

  let shuttingDown = false;
  shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[agent-desk-daemon] shutting down (${signal})`);
    try {
      await hub.shutdown();
    } finally {
      server.close();
      await unlink(config.pidPath).catch(() => {});
      const currentToken = await readFile(config.tokenPath, 'utf8').catch(() => '');
      if (currentToken.trim() === authToken) {
        await unlink(config.tokenPath).catch(() => {});
      }
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[agent-desk-daemon] fatal:', err);
  process.exit(1);
});
