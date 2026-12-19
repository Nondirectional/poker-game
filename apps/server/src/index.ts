import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { config, lanAddresses, llmEnabled } from './config';
import { createEntry } from './entry';
import { leaderboard, leaderboardCount } from './auth';
import { heartbeat, openSession, sessionStats } from './sessions';

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

const WEB_DIST = resolve(import.meta.dirname, '../../web/dist');
const entry = createEntry(config.entry);

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  if (urlPath === '/api/entry') return entry.handle(req, res);
  if ((urlPath === '/api/info' || urlPath === '/api/leaderboard') && !entry.allowed(req)) {
    res.writeHead(403).end();
    return;
  }
  if (urlPath === '/api/leaderboard') {
    const rows = leaderboard(50, 1).map((r, i) => ({ rank: i + 1, username: r.username, nick: r.nick, avatar: r.avatar, hands: r.hands, wins: r.wins, net: r.net }));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ entries: rows, total: leaderboardCount(1) }));
    return;
  }
  if (urlPath === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...sessionStats(), llm: llmEnabled() }));
    return;
  }
  // 给前端展示“怎么把房间地址分享给朋友”用
  if (urlPath === '/api/info') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ port: PORT, lan: host === '0.0.0.0' ? lanAddresses() : [], maxSeats: config.maxSeats, startingStack: config.startingStack }));
    return;
  }
  let filePath = normalize(join(WEB_DIST, urlPath));
  if (!filePath.startsWith(WEB_DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    // SPA 回退
    filePath = join(WEB_DIST, 'index.html');
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('前端尚未构建：请运行 pnpm --filter @poker/web build，或使用 pnpm dev 进行开发。');
    return;
  }
  const ext = extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(readFileSync(filePath));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  try {
    await serveStatic(req, res);
  } catch (e) {
    if (req.destroyed || res.writableEnded) return;
    console.error('[http]', e);
    res.writeHead(500);
    res.end();
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, ws => {
    if (!entry.allowed(req)) return ws.close(4003, 'Entry required');
    openSession(ws);
  });
});

const heartbeatTimer = setInterval(heartbeat, 15_000);
heartbeatTimer.unref();
server.on('close', () => clearInterval(heartbeatTimer));

const PORT = config.port;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✘ 端口 ${PORT} 已被占用。\n`
      + `    可能是上一次的 pnpm dev / pnpm start 还在运行，先结束它再启动：\n`
      + `      lsof -nP -iTCP:${PORT} -sTCP:LISTEN        # 查看占用进程\n`
      + `      kill $(lsof -tnP -iTCP:${PORT} -sTCP:LISTEN)  # 结束它\n`
      + `    或者换一个端口：PORT=8789 pnpm dev\n`);
  } else {
    console.error('服务器错误：', err);
  }
  process.exit(1);
});

const host = process.env.POKER_HOST ?? '0.0.0.0';
server.listen(PORT, host, () => {
  const llmOk = llmEnabled();
  console.log('');
  console.log('  🂡 德州扑克服务器已启动');
  console.log(`  本机:   http://localhost:${PORT}`);
  if (host === '0.0.0.0') {
    for (const a of lanAddresses()) console.log(`  局域网: http://${a}:${PORT}`);
  }
  console.log(`  LLM:    ${llmOk ? config.llm.model + ' ✓' : '未配置（机器人将仅使用规则型决策）'}`);
  console.log(`  前端:   ${existsSync(join(WEB_DIST, 'index.html')) ? '已构建 ✓' : '未构建（开发模式请用 pnpm dev）'}`);
  console.log('');
});
