#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type {
  BrowserSnapshotResult,
  LayoutAuditResult,
  ObserverStatePayload,
} from '../shared/types.js';
import { DaemonClient } from './daemon-client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultUiHtmlPath = resolve(__dirname, '..', 'observer.html');
const defaultCardHtmlPath = resolve(__dirname, '..', 'card.html');

const OBSERVER_URI = 'ui://desk/observer.html';
const CARD_URI = 'ui://desk/card.html';
const MCP_APP_MIME = 'text/html;profile=mcp-app';

const OBSERVER_PANE_META = {
  ui: { resourceUri: OBSERVER_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Agent Desk', hideFloatingComposer: true },
      { type: 'global', title: 'Agent Desk' },
    ],
  },
};

const CARD_INLINE_META = {
  ui: { resourceUri: CARD_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] as Array<'app' | 'model'> },
};

function formatBrowserResult(
  res: BrowserSnapshotResult,
  baseUrl: string,
  includeImageContent = true,
) {
  const vpText = res.viewport ? ` (${res.viewport.width}x${res.viewport.height})` : '';
  const lines = [
    `Session: ${res.sessionId}${vpText}`,
    `URL: ${res.url}`,
    `Title: ${res.title}`,
    `Preview: ${baseUrl}/s/${res.sessionId}`,
  ];
  if (res.consoleErrors.length > 0) {
    lines.push(`Console/Page errors (${res.consoleErrors.length}):`);
    for (const err of res.consoleErrors.slice(-5)) {
      lines.push(`  [${err.type}] ${err.text}`);
    }
  }
  if (res.networkErrors && res.networkErrors.length > 0) {
    lines.push(`Network errors (${res.networkErrors.length}):`);
    for (const err of res.networkErrors.slice(-5)) {
      lines.push(`  [${err.status}] ${err.method} ${err.url}`);
    }
  }
  if (res.tabs && res.tabs.length > 1) {
    lines.push(`Tabs (${res.tabs.length}):`);
    for (const tab of res.tabs) {
      lines.push(`  [${tab.index}]${tab.active ? '*' : ''} ${tab.title || '(untitled)'} — ${tab.url}`);
    }
  }
  if (res.downloads && res.downloads.length > 0) {
    lines.push(`Downloads (${res.downloads.length}):`);
    for (const dl of res.downloads.slice(-5)) {
      lines.push(
        dl.error
          ? `  - ${dl.filename} (failed: ${dl.error})`
          : `  - ${dl.filename} (${dl.sizeBytes} bytes) -> ${dl.path}`,
      );
    }
  }
  if (res.evalResult !== undefined) {
    lines.push(`Eval result: ${JSON.stringify(res.evalResult)}`);
  }
  lines.push(`Interactive elements (${res.elements.length}):`);
  for (const el of res.elements.slice(0, 60)) {
    const val = el.value !== undefined && el.value !== '' ? ` value="${el.value}"` : '';
    const href = el.href ? ` href="${el.href}"` : '';
    const scope = [el.inShadow ? 'shadow' : '', el.frameName ? `frame:${el.frameName}` : '']
      .filter(Boolean)
      .join(',');
    const scopeTag = scope ? ` (${scope})` : '';
    lines.push(`  [${el.ref}] ${el.role} "${el.name}"${scopeTag}${val}${href}`);
  }

  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  > = [{ type: 'text', text: lines.join('\n') }];

  if (includeImageContent && res.snapshot) {
    content.push({
      type: 'image',
      data: res.snapshot.dataBase64,
      mimeType: res.snapshot.mimeType,
    });
  }

  return {
    content,
    structuredContent: {
      sessionId: res.sessionId,
      url: res.url,
      title: res.title,
      viewport: res.viewport,
      previewUrl: `${baseUrl}/s/${res.sessionId}`,
      elementsCount: res.elements.length,
      consoleErrorsCount: res.consoleErrors.length,
      networkErrorsCount: res.networkErrors?.length ?? 0,
    },
  };
}

function formatLayoutAudit(res: LayoutAuditResult) {
  const lines = [
    `Session: ${res.sessionId} (${res.viewport.width}x${res.viewport.height})`,
    `URL: ${res.url}`,
    `Horizontal overflow: ${res.horizontalOverflowPx}px (scrollWidth=${res.documentScrollWidth})`,
  ];

  if (res.overflowingElements.length > 0) {
    lines.push(`Overflowing elements (${res.overflowingElements.length}):`);
    for (const item of res.overflowingElements) {
      lines.push(`  - ${item.selector} right=${item.right}px (+${item.overflowRightPx}px) "${item.text}"`);
    }
  }
  if (res.headerOverlaps.length > 0) {
    lines.push(`Header/nav overlaps (${res.headerOverlaps.length}):`);
    for (const ov of res.headerOverlaps) {
      lines.push(`  - ${ov.a} <-> ${ov.b} (${ov.overlapWidth}x${ov.overlapHeight}px)`);
    }
  }
  if (res.clippedTexts.length > 0) {
    lines.push(`Clipped texts (${res.clippedTexts.length}):`);
    for (const c of res.clippedTexts) {
      lines.push(`  - ${c.selector} (${c.scrollWidth}px > ${c.clientWidth}px) "${c.text}"`);
    }
  }
  if (res.brokenImages.length > 0) {
    lines.push(`Broken images (${res.brokenImages.length}):`);
    for (const img of res.brokenImages) {
      lines.push(`  - src="${img.src}" alt="${img.alt}"`);
    }
  }
  if (res.networkErrors.length > 0) {
    lines.push(`Network errors (${res.networkErrors.length}):`);
    for (const ne of res.networkErrors.slice(-5)) {
      lines.push(`  - [${ne.status}] ${ne.method} ${ne.url}`);
    }
  }
  if (res.consoleErrors.length > 0) {
    lines.push(`Console errors (${res.consoleErrors.length}):`);
    for (const ce of res.consoleErrors.slice(-5)) {
      lines.push(`  - [${ce.type}] ${ce.text}`);
    }
  }
  if (res.target) {
    const r = res.target.rect;
    lines.push(
      `Target: ${res.target.selector} (${r.width}x${r.height} at ${r.x},${r.y}, overflowRight=${res.target.overflowRightPx}px)`,
    );
    if (res.target.text) lines.push(`  text: "${res.target.text}"`);
    lines.push(`  computedStyles: ${JSON.stringify(res.target.computedStyles)}`);
  }

  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  > = [{ type: 'text', text: lines.join('\n') }];

  if (res.cropImage) {
    content.push({
      type: 'image',
      data: res.cropImage.dataBase64,
      mimeType: res.cropImage.mimeType,
    });
  }

  const { cropImage: _omitted, ...structured } = res;
  return {
    content,
    structuredContent: structured as unknown as Record<string, unknown>,
  };
}

async function main(): Promise<void> {
  const daemon = new DaemonClient();
  const server = new McpServer({
    name: 'agent-desk',
    version: '0.1.0',
  });

  // Register MCP App HTML resource (fetched dynamically for fast iteration).
  server.registerResource(
    'agent-desk-observer',
    OBSERVER_URI,
    {
      title: 'Agent Desk Observer',
      description: 'Live session snapshots, focus arbiter status, and dev login/app approvals',
      mimeType: MCP_APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const uiPath = process.env.AGENT_DESK_UI_HTML || defaultUiHtmlPath;
      const html = await readFile(uiPath, 'utf8');
      return {
        contents: [
          {
            uri: OBSERVER_URI,
            mimeType: MCP_APP_MIME,
            text: html,
          },
        ],
      };
    },
  );

  // Register compact Codex-style inline preview card resource.
  server.registerResource(
    'agent-desk-card',
    CARD_URI,
    {
      title: 'Agent Desk Preview Card',
      description: 'Compact inline card showing thumbnail + title that opens the full Agent Desk preview on click',
      mimeType: MCP_APP_MIME,
      _meta: {
        ui: { prefersBorder: false },
        'com.google.antigravity/ui': { scrollable: false },
      },
    },
    async () => {
      const cardPath = process.env.AGENT_DESK_CARD_HTML || defaultCardHtmlPath;
      const html = await readFile(cardPath, 'utf8');
      return {
        contents: [
          {
            uri: CARD_URI,
            mimeType: MCP_APP_MIME,
            text: html,
          },
        ],
      };
    },
  );

  // ---- Model-visible Observer & Status tools ----

  server.registerTool(
    'desk_open_observer',
    {
      title: 'Agent Desk',
      description:
        'Open the live Agent Desk Observer pane showing active browser/desktop sessions, periodic snapshots, focus lock status, and approval cards.',
      inputSchema: {
        sessionId: z.string().optional().describe('Optional session ID to focus in the preview.'),
      },
      _meta: OBSERVER_PANE_META,
    },
    async ({ sessionId }) => {
      const state = await daemon.call<ObserverStatePayload>('observer.getState', {
        sessionId,
        probeDesktop: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Agent Desk online (${daemon.baseUrl}/ui). Active sessions: ${state.sessions.length}, pending approvals: ${state.approvals.length}, pending handoffs: ${state.handoffs.length}, desktop driver: ${state.desktopDriver.installed ? (state.desktopDriver.connected ? 'ready' : 'standby') : 'missing'}.`,
          },
        ],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'desk_request_handoff',
    {
      title: 'Request User Action',
      description:
        'Show a prominent Action Needed card in the Agent Desk Observer asking the user to complete login, 2FA, captcha, review, or a desktop action directly inside the live preview. Use wait=false in interactive MCP App hosts (Antigravity sends a continuation message automatically when the user clicks "Done — continue"); use wait=true in blocking CLI harnesses.',
      inputSchema: {
        sessionId: z.string(),
        kind: z.enum(['login', '2fa', 'captcha', 'review', 'desktop_action']),
        title: z.string().describe('Short clear headline, e.g. "Sign in to Dev Stand".'),
        instructions: z
          .string()
          .describe('1-line instruction telling the user what to do in the preview.'),
        wait: z
          .boolean()
          .optional()
          .describe('If true, block until user clicks Done or Cancel. Default false.'),
        timeoutMs: z.number().int().min(5000).max(600000).optional(),
      },
      _meta: CARD_INLINE_META,
    },
    async (args) => {
      const res = await daemon.call<{
        handoff: {
          id: string;
          kind: string;
          title: string;
          status: string;
          savedProfile?: string;
        };
        previewUrl: string;
        url?: string;
        humanActionsCount?: number;
      }>('desk.requestHandoff', args);
      const summary =
        res.handoff.status === 'pending'
          ? `Handoff requested (${res.handoff.kind}): "${res.handoff.title}". Waiting for user in Agent Desk (${res.previewUrl}). Clicking "Done — continue" will resume the conversation automatically.`
          : `Handoff ${res.handoff.status}: "${res.handoff.title}". URL: ${res.url ?? ''}${res.handoff.savedProfile ? ` (saved profile: ${res.handoff.savedProfile})` : ''}. Human actions: ${res.humanActionsCount ?? 0}.`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'desk_session_status',
    {
      title: 'Agent Desk Status',
      description:
        'Check Agent Desk daemon health, active parallel sessions, pending user approvals, saved profiles, and cua-driver desktop status.',
      inputSchema: {
        probeDesktop: z.boolean().optional().describe('Probe cua-driver permissions/connection.'),
      },
      _meta: CARD_INLINE_META,
    },
    async ({ probeDesktop }) => {
      const status = await daemon.call<Record<string, unknown>>('desk.status', {
        probeDesktop: Boolean(probeDesktop),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
        structuredContent: status,
      };
    },
  );

  // ---- Browser Pool tools (parallel isolated headless Chromium) ----

  server.registerTool(
    'browser_session_start',
    {
      title: 'Start Isolated Browser Session',
      description:
        'Start an isolated headless Chromium BrowserContext that never steals focus. Supports device presets (mobile/tablet/desktop), custom viewport, locale (Accept-Language + navigator.language), timezoneId, colorScheme, extraHeaders, and copy-on-write profiles ("ephemeral" vs "dev").',
      inputSchema: {
        url: z.string().optional().describe('Initial URL to navigate to.'),
        profile: z
          .string()
          .optional()
          .describe('Profile name ("ephemeral" by default, or saved profile like "dev").'),
        label: z.string().optional().describe('Human-readable label shown in the Observer preview.'),
        preset: z
          .enum(['mobile', 'tablet', 'desktop'])
          .optional()
          .describe('Device emulation preset (mobile=390x844@2x touch, tablet=768x1024@2x, desktop=1440x900).'),
        viewport: z
          .object({
            width: z.number().int().min(200).max(3840),
            height: z.number().int().min(200).max(2160),
          })
          .optional(),
        locale: z.string().optional().describe('BCP-47 locale, e.g. "ru-RU" or "en-US".'),
        timezoneId: z.string().optional().describe('IANA timezone, e.g. "Europe/Moscow" or "UTC".'),
        colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
        extraHeaders: z
          .record(z.string())
          .optional()
          .describe('Extra HTTP headers sent on requests in this context (sensitive headers masked in logs).'),
        userAgent: z.string().optional(),
        proxy: z
          .string()
          .optional()
          .describe('Optional proxy server URL for this context (overrides AGENT_DESK_PROXY).'),
      },
      _meta: CARD_INLINE_META,
    },
    async (args) => {
      const res = await daemon.call<{
        session: { id: string };
        snapshot: BrowserSnapshotResult;
      }>('browser.start', args);
      return formatBrowserResult(res.snapshot, daemon.baseUrl, true);
    },
  );

  server.registerTool(
    'browser_configure',
    {
      title: 'Configure Browser Session',
      description:
        'Update an existing isolated browser session on the fly: switch viewport/preset (mobile/tablet/desktop), change colorScheme (light/dark), update extraHeaders, and optionally reload.',
      inputSchema: {
        sessionId: z.string(),
        preset: z.enum(['mobile', 'tablet', 'desktop']).optional(),
        viewport: z
          .object({
            width: z.number().int().min(200).max(3840),
            height: z.number().int().min(200).max(2160),
          })
          .optional(),
        colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
        extraHeaders: z.record(z.string()).optional(),
        reload: z.boolean().optional(),
      },
    },
    async (args) => {
      const snap = await daemon.call<BrowserSnapshotResult>('browser.configure', args);
      return formatBrowserResult(snap, daemon.baseUrl, true);
    },
  );

  server.registerTool(
    'browser_inspect_layout',
    {
      title: 'Inspect Responsive Layout & Element',
      description:
        'Run a responsive layout audit (horizontal overflow, overflowing elements, header/nav overlaps, clipped text, broken images, 4xx/5xx network errors, console errors). Optionally target an element by selector, ref, or (x,y) to get computedStyles and a zoomed JPEG crop.',
      inputSchema: {
        sessionId: z.string(),
        selector: z.string().optional(),
        ref: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        crop: z.boolean().optional().describe('Include zoomed JPEG crop of target element (default true).'),
        checkOverflow: z.boolean().optional().describe('Run full page overflow/overlap/image checks (default true).'),
      },
    },
    async (args) => {
      const res = await daemon.call<LayoutAuditResult>('browser.inspectLayout', args);
      return formatLayoutAudit(res);
    },
  );

  server.registerTool(
    'browser_navigate',
    {
      title: 'Navigate Browser Session',
      description: 'Navigate an existing isolated browser session to a URL and return its snapshot.',
      inputSchema: {
        sessionId: z.string().describe('Session ID from browser_session_start.'),
        url: z.string().describe('Destination URL.'),
      },
    },
    async ({ sessionId, url }) => {
      const snap = await daemon.call<BrowserSnapshotResult>('browser.navigate', {
        sessionId,
        url,
      });
      return formatBrowserResult(snap, daemon.baseUrl, true);
    },
  );

  server.registerTool(
    'browser_snapshot',
    {
      title: 'Snapshot Browser Session',
      description:
        'Read interactive DOM/ARIA element refs (passwords masked) plus console errors and optional screenshot.',
      inputSchema: {
        sessionId: z.string().describe('Browser session ID.'),
        includeImage: z.boolean().optional().describe('Include JPEG screenshot (default true).'),
        maxElements: z.number().int().min(10).max(200).optional(),
      },
    },
    async ({ sessionId, includeImage, maxElements }) => {
      const snap = await daemon.call<BrowserSnapshotResult>('browser.snapshot', {
        sessionId,
        includeImage: includeImage ?? true,
        maxElements,
      });
      return formatBrowserResult(snap, daemon.baseUrl, includeImage ?? true);
    },
  );

  server.registerTool(
    'browser_act',
    {
      title: 'Act in Browser Session',
      description:
        'Click, fill, press, select, scroll, wait_for, upload files, drag, eval JS, or switch_tab inside an isolated browser session. OAuth popups/new tabs are tracked and auto-focused automatically. Pass includeImage=false during rapid DOM loops to save tokens.',
      inputSchema: {
        sessionId: z.string(),
        action: z.enum([
          'click',
          'fill',
          'press',
          'select',
          'scroll',
          'wait_for',
          'upload',
          'drag',
          'eval',
          'switch_tab',
        ]),
        ref: z.string().optional(),
        selector: z.string().optional(),
        targetRef: z.string().optional(),
        targetSelector: z.string().optional(),
        value: z.string().optional(),
        key: z.string().optional(),
        direction: z.enum(['up', 'down', 'left', 'right']).optional(),
        amount: z.number().optional(),
        text: z.string().optional(),
        timeoutMs: z.number().optional(),
        files: z.array(z.string()).optional().describe('Absolute file paths for action="upload".'),
        expression: z.string().optional().describe('JS expression for action="eval".'),
        tabIndex: z.number().int().min(0).optional().describe('Tab index for action="switch_tab".'),
        includeImage: z
          .boolean()
          .optional()
          .describe('Include JPEG image block in model response (default true).'),
      },
    },
    async ({ includeImage, ...args }) => {
      const snap = await daemon.call<BrowserSnapshotResult>('browser.act', args);
      return formatBrowserResult(snap, daemon.baseUrl, includeImage ?? true);
    },
  );

  server.registerTool(
    'browser_auth_list',
    {
      title: 'List Saved Dev Logins (Metadata Only)',
      description:
        'List saved dev login metadata (never passwords) available for an origin so you can choose whether to sign in via browser_auth_login or test the login form directly.',
      inputSchema: {
        origin: z.string().optional().describe('Optional origin filter (e.g. http://localhost:3000).'),
      },
    },
    async ({ origin }) => {
      const res = await daemon.call<{ credentials: unknown[] }>('browser.authList', {
        origin,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'browser_auth_login',
    {
      title: 'Sign In Using Keychain Dev Login',
      description:
        'Fill and submit a login form using a dev credential stored in macOS Keychain. The password is NEVER exposed to the model. Requests user approval in Observer unless autoApprove is enabled.',
      inputSchema: {
        sessionId: z.string(),
        credentialId: z.string(),
      },
    },
    async ({ sessionId, credentialId }) => {
      const res = await daemon.call<{
        ok: true;
        urlAfter: string;
        titleAfter: string;
        label: string;
      }>('browser.authLogin', { sessionId, credentialId });
      return {
        content: [
          {
            type: 'text',
            text: `Signed in with "${res.label}". Current page: ${res.titleAfter} (${res.urlAfter})`,
          },
        ],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'browser_session_close',
    {
      title: 'Close Browser Session',
      description:
        'Close an isolated browser session and release its context. Optionally pass saveProfile (e.g. "dev") to persist cookies/localStorage before closing.',
      inputSchema: {
        sessionId: z.string(),
        saveProfile: z
          .string()
          .optional()
          .describe('Optional profile name (e.g. "dev") to save storageState before closing.'),
      },
    },
    async ({ sessionId, saveProfile }) => {
      const res = await daemon.call<{ ok: boolean; savedProfilePath?: string }>(
        'browser.close',
        { sessionId, ...(saveProfile ? { saveProfile } : {}) },
      );
      const savedNote = res.savedProfilePath
        ? ` Saved profile to ${res.savedProfilePath}.`
        : '';
      return {
        content: [{ type: 'text', text: `Closed browser session ${sessionId}.${savedNote}` }],
      };
    },
  );

  // ---- Desktop Backend tools (cua-driver + PolicyStore + FocusArbiter) ----

  server.registerTool(
    'desktop_list_windows',
    {
      title: 'List macOS Windows',
      description:
        'List macOS windows via cua-driver (read-only). Filter by app name or bundle ID when possible.',
      inputSchema: {
        app: z.string().optional(),
        onScreenOnly: z.boolean().optional(),
      },
    },
    async ({ app, onScreenOnly }) => {
      const res = await daemon.call<{ text: string; windows: unknown }>(
        'desktop.listWindows',
        { app, onScreenOnly },
      );
      return {
        content: [{ type: 'text', text: res.text }],
        structuredContent: (res.windows ?? undefined) as Record<string, unknown> | undefined,
      };
    },
  );

  server.registerTool(
    'desktop_inspect',
    {
      title: 'Inspect macOS Window',
      description:
        'Capture accessibility tree + JPEG screenshot of a macOS window in the background via cua-driver and stream it to the Observer preview. Supports since="latest" for compact AX diffs, maxDepth/timeoutMs for large windows, and auto-retries shallow/longer walks when a query truncates.',
      inputSchema: {
        sessionId: z.string().optional(),
        pid: z.number().int(),
        windowId: z.number().int(),
        app: z.string().optional(),
        query: z.string().optional(),
        maxElements: z.number().int().optional(),
        timeoutMs: z.number().int().min(100).max(120000).optional(),
        maxDepth: z.number().int().min(1).max(40).optional(),
        since: z
          .string()
          .optional()
          .describe('Pass "latest" or a prior snapshot_id for a compact AX diff.'),
        includeScreenshot: z
          .boolean()
          .optional()
          .describe('Include JPEG screenshot (default true). Set false for fast diff reads.'),
      },
      _meta: CARD_INLINE_META,
    },
    async (args) => {
      const res = await daemon.call<{
        sessionId: string;
        text: string;
        structured: Record<string, unknown> | null;
        snapshot: { mimeType: string; dataBase64: string } | null;
      }>('desktop.inspect', args);

      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text: `Session: ${res.sessionId}\n${res.text}` }];

      if (res.snapshot) {
        content.push({
          type: 'image',
          data: res.snapshot.dataBase64,
          mimeType: res.snapshot.mimeType,
        });
      }

      return {
        content,
        structuredContent: {
          sessionId: res.sessionId,
          ...(res.structured ?? {}),
        },
      };
    },
  );

  server.registerTool(
    'desktop_act',
    {
      title: 'Act on macOS App',
      description:
        'Perform an action in a macOS app via cua-driver. Checks app trust policy (asks user in Observer if untrusted), tries background delivery first, serializes foreground fallback through FocusArbiter, and refreshes Observer preview without invalidating element tokens. Set returnDiff=true for a compact post-action AX diff.',
      inputSchema: {
        sessionId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().optional(),
        windowId: z.number().int().optional(),
        action: z.enum([
          'click',
          'double_click',
          'right_click',
          'type_text',
          'press_key',
          'hotkey',
          'scroll',
          'set_value',
          'launch_app',
          'bring_to_front',
        ]),
        elementToken: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        text: z.string().optional(),
        value: z.string().optional(),
        key: z.string().optional(),
        keys: z.array(z.string()).optional(),
        direction: z.enum(['up', 'down', 'left', 'right']).optional(),
        delivery: z.enum(['auto', 'background', 'foreground']).optional(),
        returnDiff: z
          .boolean()
          .optional()
          .describe('Return a compact since="latest" AX diff right after the action.'),
      },
    },
    async (args) => {
      const res = await daemon.call<{
        sessionId: string;
        delivery: string;
        ok: boolean;
        text: string;
      }>('desktop.act', args);
      return {
        content: [
          {
            type: 'text',
            text: `Session: ${res.sessionId} (delivery: ${res.delivery}, ok: ${res.ok})\n${res.text}`,
          },
        ],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'desktop_run_steps',
    {
      title: 'Run Batched Desktop Steps',
      description:
        'Execute multiple macOS actions in ONE round-trip via cua-driver run_steps (supports element tokens or target-by-role/name, wait_for/expect checks, and observe=true for a since="latest" AX diff). Enforces PolicyStore app trust/deny before running and refreshes the Observer JPEG preview.',
      inputSchema: {
        sessionId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().optional(),
        windowId: z.number().int().optional(),
        steps: z
          .array(z.record(z.unknown()))
          .min(1)
          .max(64)
          .describe('Ordered run_steps items, e.g. [{ tool: "click", args: { role: "button", name: "OK" } }].'),
        delivery: z.enum(['auto', 'background', 'foreground']).optional(),
        observe: z
          .union([
            z.boolean(),
            z.object({
              since: z.string().nullable().optional(),
              includeScreenshot: z.boolean().optional(),
              maxElements: z.number().int().optional(),
              query: z.string().optional(),
            }),
          ])
          .optional(),
        delayMs: z.number().int().min(0).max(2000).optional(),
      },
    },
    async (args) => {
      const res = await daemon.call<{
        sessionId: string;
        delivery: string;
        ok: boolean;
        text: string;
      }>('desktop.runSteps', args);
      return {
        content: [
          {
            type: 'text',
            text: `Session: ${res.sessionId} (delivery: ${res.delivery}, ok: ${res.ok})\n${res.text}`,
          },
        ],
        structuredContent: res,
      };
    },
  );

  // ---- App-only Observer UI tools (hidden from model) ----

  server.registerTool(
    'observer_get_state',
    {
      title: 'Observer State (app only)',
      description: 'Fetch latest Observer state and snapshot frame for the UI.',
      inputSchema: {
        sessionId: z.string().optional(),
        includeAllThumbnails: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, includeAllThumbnails }) => {
      const state = await daemon.call<ObserverStatePayload>('observer.getState', {
        sessionId,
        includeAllThumbnails: Boolean(includeAllThumbnails),
        includeAuthToken: true,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ sessions: state.sessions.length }) }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'observer_session_control',
    {
      title: 'Observer Session Control (app only)',
      description: 'Pause, resume, kill, open/finish live window, or save profile for a session.',
      inputSchema: {
        sessionId: z.string(),
        action: z.enum(['pause', 'resume', 'kill', 'save_profile', 'take_over', 'finish_live_window']),
        profileName: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<Record<string, unknown>>('observer.control', args);
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_resolve_approval',
    {
      title: 'Observer Resolve Approval (app only)',
      description: 'Approve once, remember & approve, or deny a pending request.',
      inputSchema: {
        approvalId: z.string(),
        decision: z.enum(['approved_once', 'approved_remember', 'denied']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<Record<string, unknown>>(
        'observer.resolveApproval',
        args,
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_save_dev_credential',
    {
      title: 'Observer Save Dev Credential (app only)',
      description: 'Store a dev login password directly into macOS Keychain from the UI.',
      inputSchema: {
        origin: z.string(),
        label: z.string(),
        username: z.string(),
        password: z.string(),
        autoApprove: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const meta = await daemon.call<Record<string, unknown>>(
        'observer.saveCredential',
        args,
      );
      return {
        content: [{ type: 'text', text: 'Saved credential to Keychain.' }],
        structuredContent: { ok: true, credential: meta },
      };
    },
  );

  server.registerTool(
    'observer_pick_element',
    {
      title: 'Observer Pick Element (app only)',
      description: 'Resolve element and computed styles at viewport coordinates (x, y) clicked in the Observer preview.',
      inputSchema: {
        sessionId: z.string(),
        x: z.number(),
        y: z.number(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<LayoutAuditResult>('observer.pickElement', args);
      return {
        content: [{ type: 'text', text: res.target ? `${res.target.selector}` : 'no element' }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'observer_set_viewport',
    {
      title: 'Observer Set Viewport (app only)',
      description: 'Switch browser session viewport preset or auto-fit dimensions from the Observer UI.',
      inputSchema: {
        sessionId: z.string(),
        preset: z.enum(['mobile', 'tablet', 'desktop']).optional(),
        viewport: z
          .object({
            width: z.number().int().min(240).max(2560),
            height: z.number().int().min(200).max(2160),
          })
          .optional(),
        lock: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<BrowserSnapshotResult>('observer.setViewport', args);
      return {
        content: [{ type: 'text', text: `Viewport updated: ${res.viewport?.width}x${res.viewport?.height}` }],
        structuredContent: {
          sessionId: res.sessionId,
          viewport: res.viewport,
        },
      };
    },
  );

  server.registerTool(
    'observer_interactive_input',
    {
      title: 'Observer Interactive Input (app only)',
      description: 'Forward direct click/insertText/type/key/wheel from the live Observer viewport into the browser session.',
      inputSchema: {
        sessionId: z.string(),
        type: z.enum(['click', 'insertText', 'type', 'key', 'wheel']),
        x: z.number().optional(),
        y: z.number().optional(),
        button: z.enum(['left', 'right']).optional(),
        clickCount: z.number().int().min(1).max(3).optional(),
        text: z.string().optional(),
        key: z.string().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<Record<string, unknown>>(
        'browser.interactiveInput',
        args,
      );
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_get_frame',
    {
      title: 'Observer Get Frame (app only)',
      description: 'Fetch only the latest frame & URL for fast live viewport polling.',
      inputSchema: {
        sessionId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ sessionId }) => {
      const res = await daemon.call<Record<string, unknown>>('observer.getFrame', {
        sessionId,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_resolve_handoff',
    {
      title: 'Observer Resolve Handoff (app only)',
      description: 'Complete or cancel a pending agent handoff request from the Observer UI.',
      inputSchema: {
        handoffId: z.string(),
        outcome: z.enum(['completed', 'cancelled']),
        saveProfile: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<Record<string, unknown>>(
        'observer.resolveHandoff',
        args,
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_reload_page',
    {
      title: 'Observer Reload Page (app only)',
      description: 'Reload the active page in a browser session from the Observer toolbar.',
      inputSchema: {
        sessionId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ sessionId }) => {
      const res = await daemon.call<Record<string, unknown>>('browser.reload', {
        sessionId,
      });
      return {
        content: [{ type: 'text', text: 'reloaded' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_delete_credential',
    {
      title: 'Observer Delete Credential (app only)',
      description: 'Remove a saved dev credential from Keychain and metadata.',
      inputSchema: {
        id: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ id }) => {
      const res = await daemon.call<Record<string, unknown>>(
        'observer.deleteCredential',
        { id },
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'observer_manage_policy',
    {
      title: 'Observer Manage Policy (app only)',
      description: 'Trust/untrust desktop apps or add/remove allowed dev origins from the Observer UI.',
      inputSchema: {
        action: z.enum(['trust_app', 'untrust_app', 'add_origin', 'remove_origin']),
        value: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await daemon.call<Record<string, unknown>>(
        'observer.managePolicy',
        args,
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[agent-desk-mcp] fatal:', err);
  process.exit(1);
});
