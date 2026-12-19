'use strict';
/* ============================================================
   MAKE IT MEME — servidor (zero dependências, só Node 16+)
   - HTTP + Server-Sent Events (tempo real) + POST para ações
   - Salas por código, vários modos de jogo
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PLAYERS = 12;
const MAX_ROOMS = 300;
const MAX_BODY = 3 * 1024 * 1024;
const GRACE_MS = 3000; // tolerância após o fim do tempo (latência)
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

const AVATARS = ['😀','😎','🤠','🥳','🤡','👻','🤖','👽','🐸','🐵','🐱','🐶','🦊','🐼','🐧','🦄','🐙','🦖','🍕','🌮','🔥','💀','🧠','👑'];
const REACTIONS = ['😂','💀','🔥','👏','🤡','😭'];

const HINTS = [
  'Alguém muito surpreso com alguma coisa', 'Dois personagens discutindo', 'Um bicho com cara de poucos amigos',
  'Uma pessoa olhando para outra enquanto o(a) parceiro(a) reclama', 'Alguém explicando algo com muita confiança',
  'Um personagem triste na chuva', 'Alguém apontando para outra pessoa', 'Um monstro simpático',
  'Duas portas e uma decisão difícil', 'Uma pessoa cansada na frente do computador',
  'Um gato (ou cachorro) fazendo algo suspeito', 'Um herói que se deu mal', 'Alguém comemorando cedo demais',
  'Uma criatura gigante e uma pessoa minúscula', 'Alguém com cara de "não sei o que estou fazendo"',
  'Alguém acordando na segunda-feira', 'Uma pessoa encarando o celular', 'Um chefe e um funcionário',
  'Uma cena de filme dramática', 'Um personagem fingindo que está tudo bem', 'Um robô confuso',
  'Alguém prestes a fazer uma péssima ideia', 'Alguém que acabou de ver um fantasma', 'Um professor irritado',
  'Duas pessoas se encarando', 'Um personagem ostentando', 'Alguém tentando se esconder',
  'Uma pessoa dando um conselho duvidoso', 'Um personagem derrotado, deitado no chão', 'Um peixe com opinião forte',
  'Uma pessoa pulando de felicidade', 'Um personagem pensativo', 'Alguém atrasado correndo',
  'Uma multidão e uma pessoa diferente', 'Um personagem com muita preguiça', 'Um alienígena visitando a Terra',
  'Alguém que não entendeu a piada', 'Um personagem muito, muito orgulhoso', 'Uma árvore com expressão facial',
  'Alguém assistindo ao caos de camarote'
];

const MODES = {
  classic: {
    id: 'classic', engine: 'chain', steps: ['draw', 'caption'], name: 'Clássico', emoji: '🎨', min: 2,
    drawTime: 60, captionTime: 40, hints: false, chaos: false,
    desc: 'Todo mundo desenha uma base de meme. Os desenhos são sorteados e cada um legenda o meme de outra pessoa (nunca o seu!). No final todos riem e votam nos melhores.'
  },
  blitz: {
    id: 'blitz', engine: 'chain', steps: ['draw', 'caption'], name: 'Relâmpago', emoji: '⚡', min: 2,
    drawTime: 30, captionTime: 20, hints: false, chaos: false,
    desc: 'Igual ao Clássico, mas com tempo curtíssimo. Rabisco rápido, piada rápida, zero tempo para pensar.'
  },
  chaos: {
    id: 'chaos', engine: 'chain', steps: ['draw', 'caption'], name: 'Caos', emoji: '🌀', min: 2,
    drawTime: 60, captionTime: 40, hints: true, chaos: true,
    desc: 'Cada jogador recebe um tema e uma regra maluca: só uma cor, pincel gigante, mão tremida... Até as legendas têm regras!'
  },
  telephone: {
    id: 'telephone', engine: 'chain', steps: ['draw', 'caption', 'draw', 'caption'], name: 'Telefone Meme', emoji: '📞', min: 4,
    drawTime: 60, captionTime: 40, hints: false, chaos: false,
    desc: 'A corrente passa por 4 pessoas: desenhar, legendar, desenhar a REAÇÃO ao meme e legendar de novo. O final é imprevisível.'
  },
  duel: {
    id: 'duel', engine: 'duel', steps: ['draw', 'caption'], name: 'Duelo de Legendas', emoji: '⚔️', min: 3,
    drawTime: 60, captionTime: 40, hints: false, chaos: false,
    desc: 'Cada desenho recebe duas legendas diferentes, escritas por pessoas diferentes. A galera vota na melhor de cada duelo.'
  }
};

const PALETTE = ['#000000', '#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#00acc1', '#6d4c41'];

/* ---------- utilidades ---------- */
const rid = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');
const rnd = (arr) => arr[crypto.randomInt(arr.length)];
function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
class HttpError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const bad = (m, s) => new HttpError(m, s);
const clampInt = (v, lo, hi, def) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def; };

function cleanName(n) {
  n = String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  if (!n) throw bad('Digite um apelido para entrar.');
  return n;
}
function cleanAvatar(a) { return AVATARS.includes(a) ? a : rnd(AVATARS); }
function cleanText(s, max, c) {
  s = String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (c && c.id === 'oneword') s = s.split(' ')[0] || '';
  if (c && c.id === 'short') max = Math.min(max, 20);
  return s.slice(0, max);
}
function cleanCaption(top, bottom, c) {
  top = cleanText(top, 70, c); bottom = cleanText(bottom, 70, c);
  if (c && c.id === 'onlyTop') bottom = '';
  if (c && c.id === 'onlyBottom') top = '';
  return { top, bottom };
}
const hasText = (c) => !!(c && (c.top || c.bottom));

function drawConstraint() {
  const id = rnd(['mono', 'fat', 'tiny', 'noundo', 'shaky']);
  switch (id) {
    case 'mono': return { id, label: '🎨 Só uma cor', color: rnd(PALETTE) };
    case 'fat': return { id, label: '🖍️ Pincel gigante' };
    case 'tiny': return { id, label: '✏️ Só pincel fino' };
    case 'noundo': return { id, label: '🚫 Sem desfazer e sem borracha' };
    default: return { id: 'shaky', label: '🥴 Mão tremida' };
  }
}
function captionConstraint() {
  const id = rnd(['short', 'onlyTop', 'onlyBottom', 'oneword']);
  return {
    short: { id, label: '✂️ Máx. 20 letras por linha' },
    onlyTop: { id, label: '⬆️ Só texto em cima' },
    onlyBottom: { id, label: '⬇️ Só texto embaixo' },
    oneword: { id, label: '1️⃣ Uma palavra por linha' }
  }[id];
}

const modePublic = (m) => ({
  id: m.id, name: m.name, emoji: m.emoji, desc: m.desc, min: m.min, rounds: m.steps.length,
  drawTime: m.drawTime, captionTime: m.captionTime, hints: m.hints, chaos: m.chaos
});
const defaultsFor = (m) => ({ drawTime: m.drawTime, captionTime: m.captionTime, hints: !!m.hints });

/* ---------- salas ---------- */
const rooms = new Map();

function createRoom() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  const room = {
    code, created: Date.now(), last: Date.now(), hostId: null, players: [], phase: 'lobby',
    modeId: 'classic', settings: defaultsFor(MODES.classic), game: null, images: new Map(), timer: null, emptySince: null
  };
  rooms.set(code, room);
  return room;
}
function addPlayer(room, name, avatar) {
  const p = { id: rid(3), token: rid(12), name, avatar, connected: false, left: false, clients: new Set(), score: 0, dcTimer: null, lastReact: 0 };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  return p;
}
function clearTimer(room) { if (room.timer) { clearTimeout(room.timer); room.timer = null; } }
function destroyRoom(room) {
  clearTimer(room);
  for (const p of room.players) { clearTimeout(p.dcTimer); for (const r of p.clients) { try { r.end(); } catch {} } p.clients.clear(); }
  rooms.delete(room.code);
}
function transferHost(room) {
  const n = room.players.find((x) => x.connected && !x.left) || room.players.find((x) => !x.left) || room.players[0];
  room.hostId = n ? n.id : null;
}
const imgUrl = (room, id) => (id ? `/img/${room.code}/${id}` : null);

/* ---------- envio de estado ---------- */
function send(res, event, data) { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} }
function emit(room, ev, data) { for (const p of room.players) for (const r of p.clients) send(r, ev, data); }
function pushState(room, p) {
  if (!p.clients.size) return;
  const payload = JSON.stringify(viewFor(room, p));
  for (const r of p.clients) { try { r.write(`event: state\ndata: ${payload}\n\n`); } catch {} }
}
function broadcast(room) { room.last = Date.now(); for (const p of room.players) pushState(room, p); }

function unitView(room, me, c, u, stage) {
  const g = room.game;
  const d = g.chains[c].items[2 * u], cp = g.chains[c].items[2 * u + 1];
  const L = g.likes[c + ':' + u] || new Set();
  return {
    draw: { img: imgUrl(room, d.img), author: d.author, missed: !!d.missed },
    caption: stage >= 1 ? { top: cp.top || '', bottom: cp.bottom || '', author: cp.author, missed: !!cp.missed } : null,
    laughs: stage >= 1 ? L.size : 0,
    laughers: stage >= 1 ? [...L] : [],
    youLaughed: L.has(me.id),
    own: d.author === me.id || cp.author === me.id
  };
}

function viewFor(room, me) {
  const g = room.game;
  const mode = MODES[room.modeId];
  const playing = g && (room.phase === 'draw' || room.phase === 'caption');
  const v = {
    code: room.code, you: me.id, hostId: room.hostId, phase: room.phase, now: Date.now(),
    mode: modePublic(mode), settings: room.settings, maxPlayers: MAX_PLAYERS,
    players: room.players.map((p) => {
      let done = false;
      if (playing) done = g.submitted.has(p.id);
      else if (g && room.phase === 'vote' && g.duel && g.duel.status === 'voting') {
        const vv = g.duel.votes[g.duel.list[g.duel.idx]];
        done = !!vv && (vv.A.has(p.id) || vv.B.has(p.id));
      }
      return { id: p.id, name: p.name, avatar: p.avatar, connected: p.connected, score: p.score, done };
    })
  };
  if (room.phase === 'lobby') v.modes = Object.values(MODES).map(modePublic);
  if (!g) return v;

  if (playing) {
    v.step = g.step; v.stepCount = g.steps.length; v.deadline = g.deadline;
    const t = g.tasks[me.id];
    if (t) {
      v.task = { type: t.type, hint: t.hint || null, constraint: t.constraint || null, submitted: g.submitted.has(me.id) };
      if (t.targets) {
        v.task.targets = t.targets.map((x) => ({ slot: x.slot, img: imgUrl(room, g.chains[x.d].items[0].img) }));
      } else if (g.step > 0) {
        const items = g.chains[t.chain].items;
        const prev = items[g.step - 1];
        if (prev.type === 'caption') {
          const dr = items[g.step - 2];
          v.task.source = { img: imgUrl(room, dr.img), top: prev.top || '', bottom: prev.bottom || '' };
        } else {
          v.task.source = { img: imgUrl(room, prev.img), top: '', bottom: '' };
        }
      }
    }
  }
  if (room.phase === 'reveal') {
    const r = g.reveal, units = g.steps.length / 2;
    const lastUnit = r.u + 1 >= units, lastChain = r.c + 1 >= g.chains.length;
    v.reveal = {
      c: r.c, chainCount: g.chains.length, u: r.u, unitCount: units, stage: r.stage, owner: g.chains[r.c].owner,
      unit: unitView(room, me, r.c, r.u, r.stage),
      next: r.stage === 0 ? 'caption' : (lastUnit && lastChain ? 'results' : 'meme'),
      reactionsOk: true
    };
  }
  if (room.phase === 'vote' && g.duel) {
    const du = g.duel, d = du.list[du.idx], caps = g.duelCaps[d], dr = g.chains[d].items[0], vts = du.votes[d];
    const result = du.status === 'result';
    const nA = vts.A.size, nB = vts.B.size;
    v.vote = {
      idx: du.idx, total: du.list.length, status: du.status, deadline: du.deadline,
      img: imgUrl(room, dr.img), drawAuthor: result ? dr.author : null,
      options: ['A', 'B'].map((s) => ({
        slot: s, top: caps[s].top || '', bottom: caps[s].bottom || '',
        author: result ? caps[s].author : null, votes: result ? vts[s].size : null
      })),
      youEligible: du.eligible.includes(me.id),
      youVoted: vts.A.has(me.id) ? 'A' : vts.B.has(me.id) ? 'B' : null,
      voted: nA + nB, eligible: du.eligible.length,
      youAreWriter: caps.A.author === me.id || caps.B.author === me.id,
      winner: result ? (nA > nB ? 'A' : nB > nA ? 'B' : 'tie') : null
    };
  }
  if (room.phase === 'results') v.results = g.results;
  return v;
}

/* ---------- conexão / presença ---------- */
function markConnected(room, p) {
  p.connected = true; p.left = false;
  clearTimeout(p.dcTimer); p.dcTimer = null;
  room.emptySince = null;
}
function markDisconnected(room, p) {
  p.connected = false;
  if (room.hostId === p.id) transferHost(room);
  if (!room.players.some((x) => x.connected)) room.emptySince = Date.now();
  checkProgress(room);
  broadcast(room);
}
function scheduleDisconnect(room, p) {
  clearTimeout(p.dcTimer);
  p.dcTimer = setTimeout(() => {
    p.dcTimer = null;
    if (p.clients.size) return;
    if (room.phase === 'lobby') removePlayer(room, p, 'timeout');
    else markDisconnected(room, p);
  }, room.phase === 'lobby' ? 15000 : 4000);
}
function removePlayer(room, p, reason) {
  room.players = room.players.filter((x) => x !== p);
  clearTimeout(p.dcTimer);
  for (const r of p.clients) { send(r, 'kicked', { reason }); try { r.end(); } catch {} }
  p.clients.clear();
  if (!room.players.length) return destroyRoom(room);
  if (room.hostId === p.id) transferHost(room);
  broadcast(room);
}
function leavePlayer(room, p) {
  if (room.phase === 'lobby' || room.phase === 'results') return removePlayer(room, p, 'left');
  p.left = true;
  for (const r of p.clients) { send(r, 'kicked', { reason: 'left' }); try { r.end(); } catch {} }
  p.clients.clear();
  markDisconnected(room, p);
}
function checkProgress(room) {
  if (room.phase === 'draw' || room.phase === 'caption') checkComplete(room);
  else if (room.phase === 'vote') checkVoteComplete(room);
}

/* ---------- motor do jogo ---------- */
function startGame(room) {
  const mode = MODES[room.modeId];
  room.players = room.players.filter((p) => p.connected);
  if (room.players.length < mode.min) throw bad(`O modo ${mode.name} precisa de pelo menos ${mode.min} jogadores.`);
  if (!room.players.some((p) => p.id === room.hostId)) transferHost(room);
  room.players.forEach((p) => { p.score = 0; p.left = false; });
  room.images.clear();
  const order = shuffle(room.players.map((p) => p.id));
  room.game = {
    engine: mode.engine, modeId: mode.id, steps: mode.steps.slice(), order, n: order.length, step: -1,
    chains: order.map((id) => ({ owner: id, items: [] })),
    duelCaps: order.map(() => ({ A: null, B: null })),
    submitted: new Set(), tasks: {}, deadline: 0, likes: {}, reveal: null, duel: null, results: null,
    chaos: !!mode.chaos, hints: !!room.settings.hints, hintDeck: shuffle(HINTS), advancing: false
  };
  startStep(room, 0);
}

function nextHint(g) { if (!g.hintDeck.length) g.hintDeck = shuffle(HINTS); return g.hintDeck.pop(); }

function startStep(room, step) {
  const g = room.game;
  g.step = step; g.submitted = new Set(); g.tasks = {}; g.advancing = false;
  const type = g.steps[step];
  room.phase = type;
  const secs = type === 'draw' ? room.settings.drawTime : room.settings.captionTime * (g.engine === 'duel' ? 2 : 1);
  g.deadline = Date.now() + secs * 1000;
  g.order.forEach((pid, p) => {
    const t = { type };
    if (g.engine === 'duel' && type === 'caption') {
      // jogador p legenda os desenhos p-1 (slot A) e p-2 (slot B): nunca o próprio
      t.targets = [{ d: (p - 1 + g.n) % g.n, slot: 'A' }, { d: (p - 2 + g.n) % g.n, slot: 'B' }];
    } else {
      // jogador p recebe a corrente (p - step): no passo 0 é a própria; depois nunca repete
      t.chain = (((p - step) % g.n) + g.n) % g.n;
    }
    if (type === 'draw' && step === 0 && g.hints) t.hint = nextHint(g);
    if (g.chaos) t.constraint = type === 'draw' ? drawConstraint() : captionConstraint();
    g.tasks[pid] = t;
  });
  clearTimer(room);
  room.timer = setTimeout(() => endStep(room, g, step), secs * 1000 + GRACE_MS);
  broadcast(room);
}

function checkComplete(room) {
  const g = room.game;
  if (!g || g.advancing) return;
  const conn = room.players.filter((p) => p.connected && g.order.includes(p.id));
  if (conn.length && conn.every((p) => g.submitted.has(p.id))) {
    g.advancing = true;
    const step = g.step;
    setTimeout(() => endStep(room, g, step), 700);
  }
}

function endStep(room, g, step) {
  if (room.game !== g || g.step !== step || (room.phase !== 'draw' && room.phase !== 'caption')) return;
  clearTimer(room);
  const type = g.steps[step];
  g.order.forEach((pid, p) => {
    if (g.submitted.has(pid)) return;
    const t = g.tasks[pid];
    if (t.targets) {
      t.targets.forEach((x) => { g.duelCaps[x.d][x.slot] = { author: pid, top: '', bottom: '', missed: true }; });
    } else {
      g.chains[t.chain].items[step] = { type, author: pid, missed: true, img: null, top: '', bottom: '' };
    }
  });
  if (step + 1 < g.steps.length) startStep(room, step + 1);
  else if (g.engine === 'duel') startDuelVote(room);
  else startReveal(room);
}

/* --- revelação (modos em corrente) --- */
function startReveal(room) {
  clearTimer(room);
  room.phase = 'reveal';
  room.game.reveal = { c: 0, u: 0, stage: 0 };
  broadcast(room);
}
function revealNext(room) {
  const g = room.game, r = g.reveal, units = g.steps.length / 2;
  if (r.stage === 0) r.stage = 1;
  else if (r.u + 1 < units) { r.u++; r.stage = 0; }
  else if (r.c + 1 < g.chains.length) { r.c++; r.u = 0; r.stage = 0; }
  else return finishGame(room);
  broadcast(room);
}

/* --- duelo --- */
function startDuelVote(room) {
  const g = room.game;
  room.phase = 'vote';
  const list = [];
  for (let d = 0; d < g.n; d++) {
    const dr = g.chains[d].items[0], caps = g.duelCaps[d];
    if (dr && dr.img && caps.A && caps.B && (hasText(caps.A) || hasText(caps.B))) list.push(d);
  }
  g.duel = { idx: -1, status: '', deadline: 0, list, votes: {}, eligible: [] };
  nextMatchup(room);
}
function nextMatchup(room) {
  const g = room.game, du = g.duel;
  du.idx++;
  if (du.idx >= du.list.length) return finishGame(room);
  const d = du.list[du.idx], caps = g.duelCaps[d];
  du.votes[d] = { A: new Set(), B: new Set() };
  du.status = 'voting';
  du.eligible = room.players.filter((p) => p.connected && p.id !== caps.A.author && p.id !== caps.B.author).map((p) => p.id);
  const secs = 20, idx = du.idx;
  du.deadline = Date.now() + secs * 1000;
  clearTimer(room);
  room.timer = setTimeout(() => endMatchup(room, idx), secs * 1000);
  broadcast(room);
  if (!du.eligible.length) setTimeout(() => endMatchup(room, idx), 400);
}
function checkVoteComplete(room) {
  const g = room.game, du = g && g.duel;
  if (!du || du.status !== 'voting') return;
  const vts = du.votes[du.list[du.idx]];
  const el = du.eligible.filter((id) => { const q = room.players.find((x) => x.id === id); return q && q.connected; });
  if (el.every((id) => vts.A.has(id) || vts.B.has(id))) {
    const idx = du.idx;
    setTimeout(() => endMatchup(room, idx), 700);
  }
}
function endMatchup(room, idx) {
  const g = room.game, du = g && g.duel;
  if (!du || room.phase !== 'vote' || du.idx !== idx || du.status !== 'voting') return;
  clearTimer(room);
  du.status = 'result';
  du.deadline = Date.now() + 5000;
  room.timer = setTimeout(() => nextMatchup(room), 5000);
  broadcast(room);
}

/* --- fim / pontuação --- */
function finishGame(room) {
  clearTimer(room);
  const g = room.game, memes = [];
  const score = new Map(room.players.map((p) => [p.id, 0]));
  const add = (id, v) => score.set(id, (score.get(id) || 0) + v);
  if (g.engine === 'chain') {
    const units = g.steps.length / 2;
    g.chains.forEach((ch, c) => {
      for (let u = 0; u < units; u++) {
        const d = ch.items[2 * u], cp = ch.items[2 * u + 1];
        const L = [...(g.likes[c + ':' + u] || [])];
        add(cp.author, 100 * L.length); add(d.author, 50 * L.length);
        if (d.img) memes.push({ img: imgUrl(room, d.img), top: cp.top || '', bottom: cp.bottom || '', drawer: d.author, writer: cp.author, likes: L.length, likers: L });
      }
    });
  } else {
    g.duel.list.forEach((d) => {
      const dr = g.chains[d].items[0], caps = g.duelCaps[d], v = g.duel.votes[d];
      const nA = v.A.size, nB = v.B.size;
      add(caps.A.author, 100 * nA); add(caps.B.author, 100 * nB); add(dr.author, 50 * (nA + nB));
      for (const s of ['A', 'B']) {
        if (hasText(caps[s])) memes.push({ img: imgUrl(room, dr.img), top: caps[s].top, bottom: caps[s].bottom, drawer: dr.author, writer: caps[s].author, likes: v[s].size, likers: [...v[s]] });
      }
    });
  }
  room.players.forEach((p) => { p.score = score.get(p.id) || 0; });
  memes.sort((a, b) => b.likes - a.likes);
  const ranking = room.players.slice().sort((a, b) => b.score - a.score).map((p) => ({ id: p.id, score: p.score }));
  g.results = { ranking, memes: memes.slice(0, 30) };
  room.phase = 'results';
  broadcast(room);
}

function backToLobby(room) {
  clearTimer(room);
  room.phase = 'lobby'; room.game = null; room.images.clear();
  room.players = room.players.filter((p) => p.connected);
  room.players.forEach((p) => { p.score = 0; });
  if (!room.players.length) return destroyRoom(room);
  if (!room.players.some((p) => p.id === room.hostId)) transferHost(room);
  broadcast(room);
}

/* ---------- ações dos jogadores ---------- */
function parseImage(dataUrl) {
  const prefix = 'data:image/png;base64,';
  const s = String(dataUrl || '');
  if (!s.startsWith(prefix) || s.length > 3 * 1024 * 1024) throw bad('Imagem inválida.');
  const buf = Buffer.from(s.slice(prefix.length), 'base64');
  if (buf.length < 50 || buf.length > 2 * 1024 * 1024 || buf.readUInt32BE(0) !== 0x89504e47) throw bad('Imagem inválida.');
  return buf;
}

function handleAction(room, p, b) {
  const g = room.game;
  const isHost = room.hostId === p.id;
  const needHost = () => { if (!isHost) throw bad('Só o anfitrião pode fazer isso.', 403); };
  const needPhase = (...ph) => { if (!ph.includes(room.phase)) throw bad('Ação indisponível agora.'); };

  switch (b.type) {
    case 'config': {
      needHost(); needPhase('lobby');
      if (b.mode !== undefined) {
        if (!MODES[b.mode]) throw bad('Modo inválido.');
        room.modeId = b.mode; room.settings = defaultsFor(MODES[b.mode]);
      }
      if (b.drawTime !== undefined) room.settings.drawTime = clampInt(b.drawTime, 15, 240, 60);
      if (b.captionTime !== undefined) room.settings.captionTime = clampInt(b.captionTime, 10, 180, 40);
      if (b.hints !== undefined) room.settings.hints = !!b.hints;
      break;
    }
    case 'start': needHost(); needPhase('lobby'); startGame(room); return;
    case 'kick': {
      needHost(); needPhase('lobby');
      const t = room.players.find((x) => x.id === b.target);
      if (!t || t === p) throw bad('Jogador inválido.');
      return removePlayer(room, t, 'kicked');
    }
    case 'leave': return leavePlayer(room, p);
    case 'abort': needHost(); if (room.phase === 'lobby') throw bad('Ação indisponível agora.'); return backToLobby(room);
    case 'again': needHost(); needPhase('results'); return backToLobby(room);

    case 'draw': {
      needPhase('draw');
      const t = g.tasks[p.id];
      if (!t || b.step !== g.step) throw bad('Tempo esgotado!');
      if (g.submitted.has(p.id)) throw bad('Você já enviou.');
      const buf = parseImage(b.data);
      const id = rid(8);
      room.images.set(id, buf);
      g.chains[t.chain].items[g.step] = { type: 'draw', author: p.id, img: id };
      g.submitted.add(p.id);
      broadcast(room); checkComplete(room);
      return;
    }
    case 'caption': {
      needPhase('caption');
      const t = g.tasks[p.id];
      if (!t || b.step !== g.step) throw bad('Tempo esgotado!');
      if (g.submitted.has(p.id)) throw bad('Você já enviou.');
      if (t.targets) {
        const arr = Array.isArray(b.captions) ? b.captions : [];
        t.targets.forEach((x, i) => {
          const c = cleanCaption((arr[i] || {}).top, (arr[i] || {}).bottom, t.constraint);
          g.duelCaps[x.d][x.slot] = { author: p.id, top: c.top, bottom: c.bottom };
        });
      } else {
        const c = cleanCaption(b.top, b.bottom, t.constraint);
        g.chains[t.chain].items[g.step] = { type: 'caption', author: p.id, top: c.top, bottom: c.bottom };
      }
      g.submitted.add(p.id);
      broadcast(room); checkComplete(room);
      return;
    }
    case 'next': needHost(); needPhase('reveal'); return revealNext(room);
    case 'skip': needHost(); needPhase('reveal'); return finishGame(room);
    case 'laugh': {
      needPhase('reveal');
      const r = g.reveal;
      if (r.stage < 1) throw bad('Espere a legenda aparecer.');
      const d = g.chains[r.c].items[2 * r.u], cp = g.chains[r.c].items[2 * r.u + 1];
      if (d.author === p.id || cp.author === p.id) throw bad('Você não pode votar no seu próprio meme 😅');
      const key = r.c + ':' + r.u;
      const set = g.likes[key] || (g.likes[key] = new Set());
      if (set.has(p.id)) set.delete(p.id); else set.add(p.id);
      break;
    }
    case 'vote': {
      needPhase('vote');
      const du = g.duel;
      if (du.status !== 'voting') throw bad('A votação deste duelo acabou.');
      if (!du.eligible.includes(p.id)) throw bad('Você escreveu uma dessas legendas — fique só na torcida!');
      if (b.choice !== 'A' && b.choice !== 'B') throw bad('Voto inválido.');
      const vts = du.votes[du.list[du.idx]];
      vts.A.delete(p.id); vts.B.delete(p.id); vts[b.choice].add(p.id);
      broadcast(room); checkVoteComplete(room);
      return;
    }
    case 'react': {
      if (!REACTIONS.includes(b.emoji)) throw bad('Reação inválida.');
      const now = Date.now();
      if (now - p.lastReact < 120) return;
      p.lastReact = now;
      emit(room, 'reaction', { from: p.id, emoji: b.emoji });
      return;
    }
    default: throw bad('Ação desconhecida.');
  }
  broadcast(room);
}

/* ---------- HTTP ---------- */
function json(res, obj, status = 200) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(bad('Requisição grande demais.', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(bad('JSON inválido.')); } });
    req.on('error', reject);
  });
}
function findPlayer(room, token) { return room && room.players.find((x) => x.token === token); }

async function handleApi(req, res, url) {
  const body = await readJson(req);
  switch (url.pathname) {
    case '/api/create': {
      if (rooms.size >= MAX_ROOMS) throw bad('Servidor lotado. Tente de novo em alguns minutos.', 503);
      const name = cleanName(body.name);
      const room = createRoom();
      const p = addPlayer(room, name, cleanAvatar(body.avatar));
      return json(res, { code: room.code, token: p.token, id: p.id });
    }
    case '/api/join': {
      const code = String(body.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) throw bad('Sala não encontrada. Confira o código.', 404);
      const name = cleanName(body.name);
      const same = room.players.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (same && !same.connected) { same.left = false; return json(res, { code, token: same.token, id: same.id }); } // reentrada
      if (room.phase !== 'lobby') throw bad('A partida já começou. Espere a próxima rodada!');
      if (same) throw bad('Esse apelido já está na sala. Escolha outro.');
      if (room.players.length >= MAX_PLAYERS) throw bad('A sala está cheia.');
      const p = addPlayer(room, name, cleanAvatar(body.avatar));
      broadcast(room);
      return json(res, { code, token: p.token, id: p.id });
    }
    case '/api/action': {
      const room = rooms.get(String(body.room || '').toUpperCase());
      const p = findPlayer(room, body.token);
      if (!p) throw bad('Sala não encontrada.', 404);
      handleAction(room, p, body);
      return json(res, { ok: true });
    }
    default: throw bad('Rota não encontrada.', 404);
  }
}

function handleEvents(req, res, url) {
  const room = rooms.get((url.searchParams.get('room') || '').toUpperCase());
  const p = findPlayer(room, url.searchParams.get('token'));
  if (!p) return json(res, { error: 'Sala não encontrada.' }, 404);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no'
  });
  res.write('retry: 1500\n\n');
  p.clients.add(res);
  markConnected(room, p);
  broadcast(room);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  req.on('close', () => {
    clearInterval(ping);
    p.clients.delete(res);
    if (!p.clients.size && room.players.includes(p)) scheduleDisconnect(room, p);
  });
}

function handleImg(req, res, url) {
  const m = /^\/img\/([A-Z]{4})\/([0-9a-f]{16})$/.exec(url.pathname);
  const room = m && rooms.get(m[1]);
  const buf = room && room.images.get(m[2]);
  if (!buf) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=7200', 'Content-Length': buf.length });
  res.end(buf);
}

function serveIndex(res) {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html não encontrado ao lado do server.js'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET') {
      if (url.pathname === '/api/events') return handleEvents(req, res, url);
      if (url.pathname.startsWith('/img/')) return handleImg(req, res, url);
      if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
      if (url.pathname === '/' || url.pathname === '/index.html') return serveIndex(res);
      res.writeHead(404); return res.end('Not found');
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    res.writeHead(405); res.end();
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) return res.end();
    json(res, { error: e instanceof HttpError ? e.message : 'Erro interno do servidor.' }, e.status || 500);
  }
});

// limpeza de salas abandonadas
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if ((room.emptySince && now - room.emptySince > 10 * 60 * 1000) || now - room.last > 3 * 60 * 60 * 1000) destroyRoom(room);
  }
}, 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`\n  🎭 MAKE IT MEME rodando!\n  Abra: http://localhost:${PORT}\n`);
    try {
      const nets = require('os').networkInterfaces();
      for (const list of Object.values(nets)) for (const n of list) if (n.family === 'IPv4' && !n.internal) console.log(`  Na sua rede (Wi-Fi): http://${n.address}:${PORT}`);
    } catch {}
    console.log('');
  });
}
module.exports = { server };
