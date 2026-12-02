// らくがきリレー - ローカルWi-Fiで遊ぶお絵かき伝言ゲーム
// 使い方: node server.js  （Node.js 18以上・追加インストール不要）
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
// ゲーム終了後、結果（絵とことば）をひみつきちチャットに自動投稿する設定
const CHAT_HOOK_URL = process.env.CHAT_HOOK_URL || 'https://himitsu-chat.onrender.com/api/hook';
const HOOK_SECRET = process.env.HOOK_SECRET || '';

function sendResultsToChat(chains) {
  if (!HOOK_SECRET) return; // 合言葉が未設定なら送らない
  let url;
  try { url = new URL(CHAT_HOOK_URL); } catch (e) { return; }
  const albums = chains.map((chain) => chain.map((e) => ({
    type: e && e.type === 'draw' ? 'draw' : 'text',
    by: e ? e.by : '？',
    content: e ? e.content : '',
  })));
  const payload = Buffer.from(JSON.stringify({ secret: HOOK_SECRET, title: 'らくがきリレー', albums }));
  const lib = url.protocol === 'http:' ? http : https;
  const reqy = lib.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
    timeout: 20000,
  }, (r) => { r.on('data', () => {}); r.on('end', () => { if (r.statusCode !== 200) console.log('chat hook status', r.statusCode); }); });
  reqy.on('error', (e) => console.log('chat hook error', e.message));
  reqy.on('timeout', () => reqy.destroy());
  reqy.end(payload);
}
const TIMES = { write: 45, draw: 100, guess: 45 }; // 各ラウンドの秒数
const GRACE_MS = 3000;
const MAX_TEXT = 60;
const MAX_IMG = 3 * 1024 * 1024;

const HTML_PATH = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

let players = []; // {id, name, res, connected, leaveTimer}
let hostId = null;
let phase = 'lobby'; // lobby | play | results
let game = null;

const findP = (id) => players.find((p) => p.id === id);

function send(p, event, data) {
  if (p.res) {
    try { p.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) {}
  }
}

function taskType(r) { return r === 0 ? 'write' : (r % 2 === 1 ? 'draw' : 'guess'); }

function chainFor(playerIndex, round, n) { return ((playerIndex - round) % n + n) % n; }

function playerList() {
  return players.map((p) => ({
    name: p.name,
    host: p.id === hostId,
    connected: p.connected,
    done: phase === 'play' && game ? game.submitted.has(p.id) : false,
    inGame: phase !== 'lobby' && game ? game.order.includes(p.id) : true,
  }));
}

function stateFor(p) {
  const s = {
    phase,
    serverNow: Date.now(),
    me: { id: p.id, name: p.name, isHost: p.id === hostId },
    players: playerList(),
  };
  if (phase === 'play') {
    const n = game.order.length;
    const idx = game.order.indexOf(p.id);
    const type = taskType(game.round);
    s.play = {
      round: game.round,
      total: n,
      type,
      deadline: game.deadline,
      timeUp: game.timeUp,
      submitted: game.submitted.has(p.id),
      participating: idx >= 0,
    };
    if (idx >= 0 && game.round > 0) {
      const chain = game.chains[chainFor(idx, game.round, n)];
      s.play.prev = chain[chain.length - 1];
    }
  } else if (phase === 'results') {
    const chain = game.chains[game.rChain];
    s.results = {
      chainIndex: game.rChain,
      chainCount: game.chains.length,
      owner: chain[0].by,
      entries: chain.slice(0, game.rStep + 1),
      chainDone: game.rStep >= chain.length - 1,
      allDone: game.rChain >= game.chains.length - 1 && game.rStep >= chain.length - 1,
    };
  }
  return s;
}

function broadcastState() { players.forEach((p) => send(p, 'state', stateFor(p))); }
function broadcastProgress() { players.forEach((p) => send(p, 'progress', { players: playerList() })); }

function ensureHost() {
  if (!findP(hostId)) hostId = players.length ? players[0].id : null;
  if (phase !== 'lobby') {
    const h = findP(hostId);
    if (!h || !h.connected) {
      const c = players.find((p) => p.connected);
      if (c) hostId = c.id;
    }
  }
}

function resetToLobby() {
  if (game && game.timer) clearTimeout(game.timer);
  game = null;
  phase = 'lobby';
  players = players.filter((p) => p.connected);
  ensureHost();
}

function startGame() {
  const order = players.filter((p) => p.connected).map((p) => p.id);
  // 順番をシャッフル
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  game = { order, round: 0, chains: order.map(() => []), submitted: new Set(), drafts: new Map(), timeUp: false };
  phase = 'play';
  startRound();
}

function startRound() {
  const type = taskType(game.round);
  game.submitted = new Set();
  game.timeUp = false;
  game.deadline = Date.now() + TIMES[type] * 1000;
  if (game.timer) clearTimeout(game.timer);
  game.timer = setTimeout(onTimeUp, TIMES[type] * 1000);
  broadcastState();
}

function onTimeUp() {
  if (phase !== 'play') return;
  game.timeUp = true;
  broadcastState(); // クライアントが今の内容を自動送信する
  game.timer = setTimeout(finishRound, GRACE_MS);
}

function record(playerId, content) {
  const n = game.order.length;
  const idx = game.order.indexOf(playerId);
  const type = taskType(game.round);
  const p = findP(playerId);
  const entry = { type: type === 'draw' ? 'draw' : 'text', by: p ? p.name : '？', content };
  game.chains[chainFor(idx, game.round, n)][game.round] = entry;
  game.submitted.add(playerId);
}

function finishRound() {
  if (phase !== 'play') return;
  const type = taskType(game.round);
  for (const id of game.order) {
    if (!game.submitted.has(id)) record(id, type === 'draw' ? null : '（時間切れ…）');
  }
  if (game.timer) clearTimeout(game.timer);
  game.timer = null;
  game.round++;
  if (game.round >= game.order.length) {
    phase = 'results';
    game.rChain = 0;
    game.rStep = 0;
    try { sendResultsToChat(game.chains); } catch (e) {}
    broadcastState();
  } else {
    startRound();
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(HTML_PATH));
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/events') {
      const p = findP(url.searchParams.get('id'));
      if (!p) { res.writeHead(404); res.end(); return; }
      if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      if (p.res) { try { p.res.end(); } catch (e) {} }
      if (p.leaveTimer) { clearTimeout(p.leaveTimer); p.leaveTimer = null; }
      p.res = res;
      p.connected = true;
      ensureHost();
      broadcastState();
      req.on('close', () => {
        if (p.res !== res) return;
        p.res = null;
        p.connected = false;
        p.leaveTimer = setTimeout(() => {
          if (p.connected) return;
          if (phase === 'lobby') players = players.filter((x) => x !== p);
          if (!players.some((x) => x.connected)) { resetToLobby(); return; }
          ensureHost();
          broadcastState();
        }, 4000);
        broadcastProgress();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const body = await readBody(req, MAX_IMG + 10000);
      const action = url.pathname.slice(5);

      if (action === 'join') {
        const existing = findP(body.id);
        if (existing) return json(res, 200, { id: existing.id });
        if (phase !== 'lobby') return json(res, 400, { error: 'いまゲーム中です。終わるまで待ってね。' });
        const name = String(body.name || '').trim().slice(0, 12);
        if (!name) return json(res, 400, { error: '名前を入れてね。' });
        if (players.length >= 16) return json(res, 400, { error: '満員です（最大16人）。' });
        if (players.some((p) => p.name === name)) return json(res, 400, { error: 'その名前はもう使われています。' });
        const p = { id: crypto.randomBytes(12).toString('hex'), name, res: null, connected: false, leaveTimer: null };
        players.push(p);
        ensureHost();
        // SSE 接続前に抜けた場合の掃除
        p.leaveTimer = setTimeout(() => {
          if (!p.connected && phase === 'lobby') { players = players.filter((x) => x !== p); ensureHost(); broadcastState(); }
        }, 10000);
        return json(res, 200, { id: p.id });
      }

      const p = findP(body.id);
      if (!p) return json(res, 403, { error: 'もう一度参加してね。' });

      if (action === 'leave') {
        if (phase === 'lobby') {
          players = players.filter((x) => x !== p);
          if (p.res) { try { p.res.end(); } catch (e) {} }
          ensureHost();
          broadcastState();
        }
        return json(res, 200, { ok: true });
      }

      if (action === 'start') {
        if (p.id !== hostId) return json(res, 403, { error: 'ホストだけが開始できます。' });
        if (phase !== 'lobby') return json(res, 400, { error: 'すでに始まっています。' });
        if (players.filter((x) => x.connected).length < 2) return json(res, 400, { error: '2人以上で遊べます（おすすめは4人以上）。' });
        startGame();
        return json(res, 200, { ok: true });
      }

      if (action === 'submit') {
        if (phase !== 'play') return json(res, 400, { error: 'いまは送れません。' });
        if (!game.order.includes(p.id)) return json(res, 400, { error: '参加していません。' });
        if (game.submitted.has(p.id)) return json(res, 200, { ok: true });
        if (body.round !== game.round) return json(res, 200, { ok: true, stale: true });
        const type = taskType(game.round);
        let content;
        if (type === 'draw') {
          content = String(body.content || '');
          if (!/^data:image\/(png|jpeg);base64,/.test(content) || content.length > MAX_IMG) return json(res, 400, { error: '絵が送れませんでした。' });
        } else {
          content = String(body.content || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
          if (!content) content = type === 'write' ? '（ひみつのお題）' : '（？？？）';
        }
        record(p.id, content);
        const allDone = game.order.every((id) => game.submitted.has(id));
        if (allDone) finishRound();
        else { send(p, 'state', stateFor(p)); broadcastProgress(); }
        return json(res, 200, { ok: true });
      }

      if (action === 'next') {
        if (p.id !== hostId) return json(res, 403, { error: 'ホストが進めます。' });
        if (phase !== 'results') return json(res, 400, { error: '結果発表中ではありません。' });
        const chain = game.chains[game.rChain];
        if (game.rStep < chain.length - 1) game.rStep++;
        else if (game.rChain < game.chains.length - 1) { game.rChain++; game.rStep = 0; }
        broadcastState();
        return json(res, 200, { ok: true });
      }

      if (action === 'restart') {
        if (p.id !== hostId) return json(res, 403, { error: 'ホストが操作できます。' });
        resetToLobby();
        broadcastState();
        return json(res, 200, { ok: true });
      }

      return json(res, 404, { error: 'not found' });
    }

    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: '送信に失敗しました。' });
  }
});

setInterval(() => {
  players.forEach((p) => { if (p.res) { try { p.res.write(': ping\n\n'); } catch (e) {} } });
}, 20000);

server.listen(PORT, '0.0.0.0', () => {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
  }
  console.log('');
  console.log('  らくがきリレー 起動しました！ (port ' + PORT + ')');
  console.log('  このPCで遊ぶ:      http://localhost:' + PORT);
  ips.forEach((ip) => console.log('  スマホから参加:    http://' + ip + ':' + PORT));
  console.log('');
  console.log('  ※ スマホはこのPCと同じWi-Fiにつないでください');
  console.log('  ※ 終了するときはこの画面で Ctrl + C');
  console.log('');
});
