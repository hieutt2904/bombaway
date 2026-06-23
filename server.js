// Bombaway — LAN multiplayer Bomberman-style game server.
// Authoritative server: holds all game state, ticks at 30 Hz, broadcasts to clients.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// ---------- Config ----------
const PORT = process.env.PORT || 3000;
const TILE = 40;                 // logical pixels per tile (rendering scale)
const COLS = 15, ROWS = 13;      // map size (odd => classic pillar grid)
const TICK = 1000 / 30;          // server tick interval (ms)
const PLAYER_HB = TILE * 0.34;   // player half-box for collision
const PLAYER_SPEED = 110;        // base px/sec
const SPEED_STEP = 22;           // px/sec per speed-up
const SPEED_MAX = 220;
const BOMB_FUSE = 2.4;           // seconds before a bomb explodes
const FLAME_TIME = 0.5;          // seconds an explosion cell stays lethal
const BLOCK_FILL = 0.78;         // chance an eligible interior tile is a destructible block
const POWERUP_CHANCE = 0.30;     // chance a destroyed block drops a power-up

const COLORS = ['#e74c3c','#3498db','#2ecc71','#f1c40f','#9b59b6','#e67e22','#1abc9c','#ffffff'];
const COLOR_NAMES = ['Đỏ','Xanh','Lá','Vàng','Tím','Cam','Ngọc','Trắng'];
const SPAWNS = [ // up to 8: corners + mid-edges (col,row), all on empty tiles
  [1,1],[COLS-2,ROWS-2],[COLS-2,1],[1,ROWS-2],
  [Math.floor(COLS/2),1],[Math.floor(COLS/2),ROWS-2],[1,Math.floor(ROWS/2)],[COLS-2,Math.floor(ROWS/2)]
];

// Tiles: 'W' solid wall, 'B' destructible block, '.' empty
let grid = [];
let players = new Map();   // id -> player
let bombs = [];            // {id,c,r,owner,range,fuse,pass:Set}
let flames = [];           // {c,r,t}
let powerups = [];         // {c,r,kind}
let phase = 'lobby';       // 'lobby' | 'countdown' | 'playing' | 'over'
let countdown = null;      // seconds left before round starts (when phase==='countdown')
let winnerText = '';
let nextId = 1;
let nextBombId = 1;

// ---------- Map generation ----------
function rand() { return Math.random(); }

function genMap() {
  grid = [];
  for (let r = 0; r < ROWS; r++) {
    const row = [];
    for (let c = 0; c < COLS; c++) {
      if (c === 0 || r === 0 || c === COLS - 1 || r === ROWS - 1) row.push('W');
      else if (c % 2 === 0 && r % 2 === 0) row.push('W');
      else row.push('.');
    }
    grid.push(row);
  }
  // Spawn-safe tiles (spawn + neighbours stay empty so players aren't boxed in)
  const safe = new Set();
  const activeSpawns = SPAWNS.slice(0, Math.max(2, players.size));
  for (const [sc, sr] of activeSpawns) {
    for (const [dc, dr] of [[0,0],[1,0],[-1,0],[0,1],[0,-1]]) {
      safe.add((sc + dc) + ',' + (sr + dr));
    }
  }
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      if (grid[r][c] !== '.') continue;
      if (safe.has(c + ',' + r)) continue;
      if (rand() < BLOCK_FILL) grid[r][c] = 'B';
    }
  }
}

// ---------- Game lifecycle ----------
function startGame() {
  genMap();
  bombs = []; flames = []; powerups = [];
  let i = 0;
  for (const p of players.values()) {
    const [sc, sr] = SPAWNS[i % SPAWNS.length];
    p.px = sc * TILE + TILE / 2;
    p.py = sr * TILE + TILE / 2;
    p.alive = true;
    p.bombMax = 1;
    p.range = 2;
    p.speed = PLAYER_SPEED;
    p.input = { up: false, down: false, left: false, right: false };
    p.passBombs = new Set();
    p.spawnIndex = i;
    p.ready = false;        // must ready-up again for the next round
    i++;
  }
  phase = 'playing';
  countdown = null;
  winnerText = '';
}

function allReady() {
  return players.size >= 2 && [...players.values()].every(p => p.ready);
}

function checkWin() {
  const alive = [...players.values()].filter(p => p.alive);
  if (players.size >= 2 && alive.length <= 1) {
    phase = 'over';
    winnerText = alive.length === 1
      ? `${alive[0].name} thắng!`
      : 'Hòa! Tất cả cùng nổ.';
  } else if (players.size < 2) {
    phase = 'over';
    winnerText = 'Không đủ người chơi.';
  }
}

// ---------- Collision ----------
function tileAt(px, py) {
  const c = Math.floor(px / TILE), r = Math.floor(py / TILE);
  if (c < 0 || r < 0 || c >= COLS || r >= ROWS) return 'W';
  return grid[r][c];
}

function bombAt(c, r) {
  return bombs.find(b => b.c === c && b.r === r);
}

// Can the player's box be centered at (px,py) without hitting solids/bombs?
function free(px, py, p) {
  const pts = [
    [px - PLAYER_HB, py - PLAYER_HB], [px + PLAYER_HB, py - PLAYER_HB],
    [px - PLAYER_HB, py + PLAYER_HB], [px + PLAYER_HB, py + PLAYER_HB],
  ];
  for (const [x, y] of pts) {
    const c = Math.floor(x / TILE), r = Math.floor(y / TILE);
    if (c < 0 || r < 0 || c >= COLS || r >= ROWS) return false;
    const t = grid[r][c];
    if (t === 'W' || t === 'B') return false;
    const b = bombAt(c, r);
    if (b && !p.passBombs.has(b.id)) return false;
  }
  return true;
}

function moveAxis(p, vx, vy, dt) {
  const step = (vx !== 0 ? vx : vy) * dt;
  if (vx !== 0) {
    const nx = p.px + step;
    if (free(nx, p.py, p)) { p.px = nx; return; }
    // Corner assist: slide toward nearest row center to round corners
    const rowCenter = Math.round((p.py - TILE / 2) / TILE) * TILE + TILE / 2;
    const ady = rowCenter - p.py;
    if (Math.abs(ady) > 1 && Math.abs(ady) < TILE * 0.7) {
      const ny = p.py + Math.sign(ady) * Math.min(Math.abs(ady), p.speed * dt);
      if (free(p.px, ny, p)) p.py = ny;
    }
  } else if (vy !== 0) {
    const ny = p.py + step;
    if (free(p.px, ny, p)) { p.py = ny; return; }
    const colCenter = Math.round((p.px - TILE / 2) / TILE) * TILE + TILE / 2;
    const adx = colCenter - p.px;
    if (Math.abs(adx) > 1 && Math.abs(adx) < TILE * 0.7) {
      const nx = p.px + Math.sign(adx) * Math.min(Math.abs(adx), p.speed * dt);
      if (free(nx, p.py, p)) p.px = nx;
    }
  }
}

// ---------- Bombs & explosions ----------
function placeBomb(p) {
  if (!p.alive) return;
  const c = Math.round((p.px - TILE / 2) / TILE);
  const r = Math.round((p.py - TILE / 2) / TILE);
  if (bombAt(c, r)) return;
  const active = bombs.filter(b => b.owner === p.id).length;
  if (active >= p.bombMax) return;
  const b = { id: nextBombId++, c, r, owner: p.id, range: p.range, fuse: BOMB_FUSE, pass: new Set() };
  // Everyone currently overlapping the tile may pass until they leave it
  for (const q of players.values()) {
    if (overlapsTile(q, c, r)) q.passBombs.add(b.id);
  }
  bombs.push(b);
}

function overlapsTile(p, c, r) {
  const left = c * TILE, right = left + TILE, top = r * TILE, bottom = top + TILE;
  return p.px + PLAYER_HB > left && p.px - PLAYER_HB < right &&
         p.py + PLAYER_HB > top && p.py - PLAYER_HB < bottom;
}

function explodeBomb(b, queue) {
  addFlame(b.c, b.r);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  for (const [dc, dr] of dirs) {
    for (let i = 1; i <= b.range; i++) {
      const c = b.c + dc * i, r = b.r + dr * i;
      if (c < 0 || r < 0 || c >= COLS || r >= ROWS) break;
      const t = grid[r][c];
      if (t === 'W') break;
      addFlame(c, r);
      if (t === 'B') { destroyBlock(c, r); break; }
      const other = bombAt(c, r);
      if (other && other.fuse > 0) { other.fuse = 0; queue.push(other); }
    }
  }
}

function addFlame(c, r) {
  const ex = flames.find(f => f.c === c && f.r === r);
  if (ex) ex.t = FLAME_TIME; else flames.push({ c, r, t: FLAME_TIME });
}

function destroyBlock(c, r) {
  grid[r][c] = '.';
  if (rand() < POWERUP_CHANCE) {
    const kinds = ['bomb', 'fire', 'speed'];
    powerups.push({ c, r, kind: kinds[Math.floor(rand() * kinds.length)] });
  }
}

// ---------- Main tick ----------
function tick() {
  const dt = TICK / 1000;

  // Lobby / game-over: auto-start a countdown once everyone is ready.
  if (phase === 'lobby' || phase === 'over') {
    if (allReady()) { phase = 'countdown'; countdown = 3.0; }
    return;
  }
  // Countdown: cancel if anyone un-readies or leaves, otherwise start at 0.
  if (phase === 'countdown') {
    if (!allReady()) { phase = 'lobby'; countdown = null; return; }
    countdown -= dt;
    if (countdown <= 0) startGame();
    return;
  }
  if (phase !== 'playing') return;

  for (const p of players.values()) {
    if (!p.alive) continue;
    const inp = p.input;
    let vx = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
    let vy = (inp.down ? 1 : 0) - (inp.up ? 1 : 0);
    if (vx !== 0) { p.dir = vx > 0 ? 'right' : 'left'; moveAxis(p, vx * p.speed, 0, dt); }
    if (vy !== 0) { p.dir = vy > 0 ? 'down' : 'up'; moveAxis(p, 0, vy * p.speed, dt); }

    // Release bomb-pass once the player has stepped off that bomb's tile
    for (const id of [...p.passBombs]) {
      const b = bombs.find(x => x.id === id);
      if (!b || !overlapsTile(p, b.c, b.r)) p.passBombs.delete(id);
    }

    // Collect power-ups
    const pc = Math.floor(p.px / TILE), pr = Math.floor(p.py / TILE);
    const puIdx = powerups.findIndex(u => u.c === pc && u.r === pr);
    if (puIdx >= 0) {
      const u = powerups[puIdx];
      if (u.kind === 'bomb') p.bombMax++;
      else if (u.kind === 'fire') p.range++;
      else if (u.kind === 'speed') p.speed = Math.min(SPEED_MAX, p.speed + SPEED_STEP);
      powerups.splice(puIdx, 1);
    }
  }

  // Tick bombs
  const toExplode = [];
  for (const b of bombs) {
    b.fuse -= dt;
    if (b.fuse <= 0) toExplode.push(b);
  }
  if (toExplode.length) {
    const queue = [...toExplode];
    const done = new Set();
    while (queue.length) {
      const b = queue.shift();
      if (done.has(b.id)) continue;
      done.add(b.id);
      explodeBomb(b, queue);
    }
    bombs = bombs.filter(b => !done.has(b.id));
  }

  // Tick flames
  for (const f of flames) f.t -= dt;
  flames = flames.filter(f => f.t > 0);

  // Kill players standing in flame
  for (const p of players.values()) {
    if (!p.alive) continue;
    const c = Math.floor(p.px / TILE), r = Math.floor(p.py / TILE);
    if (flames.some(f => f.c === c && f.r === r)) p.alive = false;
  }

  checkWin();
}

// ---------- Networking ----------
function snapshot() {
  return {
    t: 'state',
    phase,
    countdown: countdown !== null ? Math.ceil(countdown) : null,
    winner: winnerText,
    tile: TILE, cols: COLS, rows: ROWS,
    grid: grid.map(row => row.join('')),
    players: [...players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, x: Math.round(p.px), y: Math.round(p.py),
      dir: p.dir, alive: p.alive, ready: !!p.ready, bombMax: p.bombMax, range: p.range,
    })),
    bombs: bombs.map(b => ({ c: b.c, r: b.r, fuse: +b.fuse.toFixed(2), range: b.range })),
    flames: flames.map(f => ({ c: f.c, r: f.r })),
    powerups: powerups.map(u => ({ c: u.c, r: u.r, kind: u.kind })),
  };
}

const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.join(__dirname, 'public', path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(file);
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

wss.on('connection', (ws) => {
  let player = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join') {
      // Reconnect/dedupe: a browser keeps the same token, so re-joining replaces
      // its own old entry instead of piling up "ghost" players that fill the room.
      const token = typeof m.token === 'string' ? m.token : null;
      if (token) {
        for (const [pid, q] of players) {
          if (q.token === token) players.delete(pid);
        }
      }
      if (players.size >= 8) { ws.send(JSON.stringify({ t: 'full' })); return; }
      const id = nextId++;
      const idx = players.size;
      player = {
        id, token, name: (m.name || '').slice(0, 12) || COLOR_NAMES[idx % 8],
        color: COLORS[idx % COLORS.length], px: 0, py: 0, dir: 'down',
        alive: false, input: { up: false, down: false, left: false, right: false },
        bombMax: 1, range: 2, speed: PLAYER_SPEED, passBombs: new Set(), ready: false,
      };
      players.set(id, player);
      ws.player = player;
      ws.send(JSON.stringify({ t: 'welcome', id, color: player.color }));
    } else if (!player) {
      return;
    } else if (m.t === 'input') {
      player.input = {
        up: !!m.up, down: !!m.down, left: !!m.left, right: !!m.right,
      };
    } else if (m.t === 'bomb') {
      if (phase === 'playing') placeBomb(player);
    } else if (m.t === 'ready') {
      // Toggle ready in the waiting phases (lobby / game-over / during countdown)
      if (phase === 'lobby' || phase === 'over' || phase === 'countdown') {
        player.ready = (typeof m.ready === 'boolean') ? m.ready : !player.ready;
      }
    } else if (m.t === 'setname') {
      player.name = (m.name || '').slice(0, 12) || player.name;
    }
  });

  ws.on('close', () => {
    if (player) {
      // Only remove if this socket still owns that player (a newer reconnect may have replaced it)
      if (players.get(player.id) === player) players.delete(player.id);
      if (phase === 'playing') checkWin();
    }
  });
});

// Heartbeat: drop dead connections (closed tabs, lost wifi) so they don't clog the room.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 10000);

genMap();   // build an initial map so the lobby has a valid grid to render
setInterval(tick, TICK);
setInterval(() => broadcast(snapshot()), TICK);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  💣 Bombaway đang chạy!`);
  console.log(`  Trên máy này:   http://localhost:${PORT}`);
  console.log(`  Trong mạng LAN: http://<IP-máy-này>:${PORT}`);
  console.log(`  (2–8 người cùng WiFi mở link là chơi được)\n`);
});
