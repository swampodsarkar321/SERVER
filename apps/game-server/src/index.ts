import { createServer } from 'node:http';
import { Server, Room, type Client } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { XCoreRoom } from './room.js';

/**
 * ARENA X authoritative game server (Colyseus).
 * Rooms:
 *  - "xcore"        — 3v3 X-Core competitive match (see room.ts for the trust model)
 *  - "xcore_lobby"  — lightweight presence/lobby probe used by the client Quick Match check
 *
 * The WebSocket transport shares one HTTP server with a tiny health API:
 *   GET /health → { ok, service, uptimeSec, rooms, players }
 *   GET /       → service info
 * Render (and GitHub Actions health checks) probe /health; on free-tier services the
 * first request doubles as the wake-up call after spin-down.
 *
 * Deployment: PORT env (default 2567), binds 0.0.0.0. Redis presence/driver can be
 * injected here for horizontal scaling (see docs/MULTIPLAYER.md).
 */

class LobbyRoom extends Room {
  private names = new Map<string, string>();
  onCreate(): void {
    this.maxClients = 64;
    console.log(`[xcore_lobby] room ${this.roomId} created`);
  }
  onJoin(client: Client, options: { name?: string } = {}): void {
    this.names.set(client.sessionId, (options.name ?? 'OPERATOR').slice(0, 20));
    this.broadcast('roster', { count: this.names.size, players: [...this.names.values()] });
    client.send('system', { text: 'Connected to ARENA X lobby. Create/join an xcore room to play.' });
  }
  onLeave(client: Client): void {
    this.names.delete(client.sessionId);
    this.broadcast('roster', { count: this.names.size, players: [...this.names.values()] });
  }
}

const port = parseInt(process.env.PORT ?? '2567', 10);
const startedAt = Date.now();

const httpServer = createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/health') {
    const body = JSON.stringify({
      ok: true,
      service: 'arena-x-game-server',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ service: 'ARENA X game server', ws: 'connect to this host on the same port', health: '/health' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found' }));
});

const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer }),
  greet: false,
});

gameServer.define('xcore', XCoreRoom);
gameServer.define('xcore_lobby', LobbyRoom);

gameServer.listen(port, '0.0.0.0').then(() => {
  console.log(`ARENA X game server listening on ws://0.0.0.0:${port} (rooms: xcore, xcore_lobby)`);
  console.log(`Health check: http://0.0.0.0:${port}/health`);
  console.log('Authoritative simulation: 20 Hz snapshots, server-validated movement/fire/terrain/match state.');
}).catch((err) => {
  console.error('Failed to start ARENA X game server:', err);
  process.exit(1);
});

process.on('SIGINT', () => { void gameServer.gracefullyShutdown(true).finally(() => process.exit(0)); });
process.on('SIGTERM', () => { void gameServer.gracefullyShutdown(true).finally(() => process.exit(0)); });
