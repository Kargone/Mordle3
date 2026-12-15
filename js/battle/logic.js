// Battle mode rules. Pure functions over a plain room object; no Firebase code.
//
// Players take turns guessing on one shared board. A turn lasts
// settings.turnSecs; when it runs out the turn is skipped. The first player to
// guess the word wins the round. A match is settings.rounds rounds
// (0 = unlimited: it goes on until the host ends it).
//
// Co-op (settings.game = 'coop'): the same room, but everyone is on one team.
// There are no turns: anyone can submit a guess at any time, guesses are
// unlimited, and a round ends when the team finds the word.
//
// Race (settings.game = 'race'): everyone guesses the same word at once on their
// own board, with unlimited guesses. Nobody sees anyone else's words, only how
// far they've got (guess count and best row of colours). First to find it wins
// the round. All guesses still live in room.guesses (tagged by uid); the views
// just never show another player's letters.
//
// Room shape (one Firestore doc, rooms/{code}):
// {
//   code, hostUid, public, status: 'lobby' | 'playing' | 'roundOver' | 'matchOver',
//   settings: { turnSecs, rounds, maxPlayers, hard },
//   players: { [uid]: { name, color, score, seen, away } }, // seen = ms timestamp; away = app closed or in the background
//   order: [uid, ...],                                    // join order
//   round, seed, guesses: [{ uid, word }], turn: { uid, id } | null (always null in co-op and race),
//   winner, startedAt (this round), solved (co-op words found this match), createdAt, updatedAt
// }

import { evaluateGuess, hardModeViolation, WORD_LENGTH } from '../game.js';

export const COLORS = ['#a78bfa', '#f472b6', '#60a5fa', '#a3e635', '#f87171', '#e879f9', '#cbd5e1', '#fde047'];
export const LIMITS = {
  turnSecs: { min: 5, max: 60, step: 5 },
  rounds: { min: 1, max: 10, step: 1 },
  maxPlayers: { min: 2, max: 8, step: 1 },
};
export const DEFAULT_SETTINGS = { game: 'battle', turnSecs: 10, rounds: 0, maxPlayers: 8, hard: false };
export const GAMES = ['battle', 'coop', 'race'];
export const UNLIMITED = 0; // settings.rounds value for "keep playing until the host ends the match"
export const AWAY_MS = 30_000; // no heartbeat for this long = gone
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function makeCode(rand = Math.random) {
  return Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(rand() * CODE_CHARS.length)]).join('');
}

export function normalizeCode(text) {
  const code = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === 4 && [...code].every((c) => CODE_CHARS.includes(c)) ? code : null;
}

export function cleanName(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);
}

const clamp = (n, { min, max }) => Math.min(max, Math.max(min, Math.round(Number(n) || 0)));

export function cleanSettings(s = {}) {
  return {
    game: GAMES.includes(s.game) ? s.game : DEFAULT_SETTINGS.game,
    turnSecs: clamp(s.turnSecs ?? DEFAULT_SETTINGS.turnSecs, LIMITS.turnSecs),
    rounds: Number(s.rounds ?? DEFAULT_SETTINGS.rounds) === UNLIMITED ? UNLIMITED : clamp(s.rounds, LIMITS.rounds),
    maxPlayers: clamp(s.maxPlayers ?? DEFAULT_SETTINGS.maxPlayers, LIMITS.maxPlayers),
    hard: !!s.hard,
  };
}

/**
 * A stepper press: the setting's next value. Rounds go 1 … 10, then ∞ (unlimited).
 */
export function stepSetting(key, value, step) {
  const lim = LIMITS[key];
  if (key === 'rounds') {
    const pos = value === UNLIMITED ? lim.max + 1 : value; // ∞ sits just past the max
    const next = Math.min(lim.max + 1, Math.max(lim.min, pos + step));
    return next > lim.max ? UNLIMITED : next;
  }
  return Math.min(lim.max, Math.max(lim.min, value + step * lim.step));
}

/** Last stepper position? (for disabling − and +) */
export function atLimit(key, value, step) {
  return stepSetting(key, value, step) === value;
}

export const isUnlimited = (room) => room.settings.rounds === UNLIMITED;
export const isCoop = (room) => room.settings.game === 'coop';
export const isRace = (room) => room.settings.game === 'race';
/** Battle is the only game with turns. */
export const hasTurns = (room) => !isCoop(room) && !isRace(room);

export function isPresent(room, uid, now) {
  const p = room.players?.[uid];
  return !!p && now - (p.seen ?? 0) < AWAY_MS;
}

/**
 * Can take a turn: present, and the game isn't closed or in the background.
 * (Hosting only needs isPresent, so a quick app switch doesn't hand the room over.)
 */
export function isActive(room, uid, now) {
  return isPresent(room, uid, now) && !room.players[uid].away;
}

export const presentPlayers = (room, now) => room.order.filter((uid) => isPresent(room, uid, now));

export function createRoom({ code, uid, name, now }) {
  return {
    code,
    hostUid: uid,
    public: true,
    status: 'lobby',
    settings: { ...DEFAULT_SETTINGS },
    players: { [uid]: { name: cleanName(name) || 'Player', color: COLORS[0], score: 0, seen: now } },
    order: [uid],
    round: 0,
    seed: null,
    guesses: [],
    turn: null,
    winner: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Join, or come back to, a room. */
export function joinRoom(room, { uid, name, now }) {
  const existing = room.players[uid];
  if (existing) {
    return { room: { ...room, players: { ...room.players, [uid]: { ...existing, name: cleanName(name) || existing.name, seen: now, away: false } }, updatedAt: now } };
  }
  if (room.status !== 'lobby') return { error: 'started' };
  if (room.order.length >= room.settings.maxPlayers) return { error: 'full' };
  const used = new Set(Object.values(room.players).map((p) => p.color));
  const color = COLORS.find((c) => !used.has(c)) ?? COLORS[room.order.length % COLORS.length];
  return {
    room: {
      ...room,
      players: { ...room.players, [uid]: { name: cleanName(name) || 'Player', color, score: 0, seen: now } },
      order: [...room.order, uid],
      updatedAt: now,
    },
  };
}

/** Next active player after `uid` in turn order. Falls back to `uid` if nobody else is here. */
export function nextTurnUid(room, uid, now) {
  const n = room.order.length;
  const start = room.order.indexOf(uid);
  for (let i = 1; i <= n; i++) {
    const cand = room.order[(start + i + n) % n];
    if (isActive(room, cand, now)) return cand;
  }
  return uid;
}

/** Timeouts in a row (in one word) that cost a player their next turn. */
export const MISSES_TO_SIT_OUT = 2;

/**
 * Hand the turn on from `uid`. Players who earned a sit-out (see skipTurn) are
 * passed over once and their flag cleared. Returns the new turn and players.
 * `satOut` lists who was passed over, so every device can say so.
 */
export function passTurn(room, uid, now) {
  const n = room.order.length;
  const start = room.order.indexOf(uid);
  const players = { ...room.players };
  const satOut = [];
  let next = null;
  for (let i = 1; i <= n && !next; i++) {
    const cand = room.order[(start + i + n) % n];
    if (!isActive(room, cand, now)) continue;
    if (players[cand].sitOut && cand !== uid) {
      players[cand] = { ...players[cand], sitOut: false };
      satOut.push(cand);
      continue;
    }
    next = cand;
  }
  // Everyone else is sitting out: the first of them plays after all.
  if (!next) next = satOut.shift() ?? uid;
  if (players[next].sitOut) players[next] = { ...players[next], sitOut: false };
  const turn = { uid: next, id: room.turn.id + 1 };
  if (satOut.length) turn.satOut = satOut;
  return { turn, players };
}

/** Leave a room. Returns { room: null } when the last player leaves (delete it). */
export function leaveRoom(room, { uid, now }) {
  if (!room.players[uid]) return { room };
  const players = { ...room.players };
  delete players[uid];
  const order = room.order.filter((u) => u !== uid);
  if (!order.length) return { room: null };
  let next = { ...room, players, order, updatedAt: now };
  if (room.hostUid === uid) next.hostUid = order.find((u) => isPresent(next, u, now)) ?? order[0];
  if (room.turn?.uid === uid) {
    const passed = passTurn(room, uid, now);
    next.turn = passed.turn;
    for (const u of order) next.players[u] = passed.players[u];
    if (next.turn.uid === uid) next.turn = { uid: order[0], id: room.turn.id + 1 };
  }
  if (room.status === 'playing' && order.length === 1 && room.order.length > 1 && !isCoop(room)) {
    // Everyone else left mid-round: nothing to race against, end the round.
    next = { ...next, status: 'roundOver', turn: null, winner: null };
  }
  return { room: next };
}

/**
 * This device switched accounts (signed in with Google, or signed out) while in
 * the room: `uid` (already joined) takes over `oldUid`'s seat — name, colour,
 * score, turn position and host role — and the old entry goes. Null if there's
 * nothing to move.
 */
export function replacePlayer(room, { uid, oldUid, now }) {
  const old = room.players[oldUid];
  if (!old || !room.players[uid] || uid === oldUid) return null;
  const swap = (u) => (u === oldUid ? uid : u);
  const players = { ...room.players, [uid]: { ...old, seen: now, away: false } };
  delete players[oldUid];
  return {
    ...room,
    players,
    order: room.order.filter((u) => u !== uid).map(swap),
    hostUid: swap(room.hostUid),
    turn: room.turn ? { ...room.turn, uid: swap(room.turn.uid) } : room.turn,
    winner: room.winner == null ? room.winner : swap(room.winner),
    guesses: room.guesses.map((g) => (g.uid === oldUid ? { ...g, uid } : g)),
    updatedAt: now,
  };
}

/** If the host has gone quiet, the first present player takes over. */
export function claimHost(room, { uid, now }) {
  if (isPresent(room, room.hostUid, now) || !isPresent(room, uid, now)) return null;
  const heir = room.order.find((u) => isPresent(room, u, now));
  return heir === uid ? { ...room, hostUid: uid, updatedAt: now } : null;
}

export function updateSettings(room, { uid, patch, now }) {
  if (uid !== room.hostUid || room.status !== 'lobby') return null;
  const settings = cleanSettings({ ...room.settings, ...patch });
  if (settings.maxPlayers < room.order.length) settings.maxPlayers = room.order.length;
  return { ...room, settings, public: 'public' in patch ? !!patch.public : room.public, updatedAt: now };
}

/** Start the next round (round 1 resets the scores). Host only. */
export function startRound(room, { uid, seed, now }) {
  if (uid !== room.hostUid) return { error: 'host' };
  const newMatch = room.status === 'lobby' || room.status === 'matchOver';
  if (!newMatch && room.status !== 'roundOver') return { error: 'state' };
  if (presentPlayers(room, now).length < 2) return { error: 'players' };

  const players = { ...room.players };
  for (const u of Object.keys(players)) {
    // Timeouts and sit-outs only count within a word.
    const { misses, sitOut, ...p } = players[u];
    players[u] = newMatch ? { ...p, score: 0 } : p;
  }
  const round = newMatch ? 1 : room.round + 1;
  // The first turn rotates each round so nobody always goes first.
  const preferred = room.order[(round - 1) % room.order.length];
  const first = isActive(room, preferred, now) ? preferred : nextTurnUid(room, preferred, now);
  const turnId = (room.turnId ?? room.turn?.id ?? 0) + 1;
  return {
    room: {
      ...room, players, round, seed,
      status: 'playing',
      guesses: [],
      winner: null,
      turn: hasTurns(room) ? { uid: first, id: turnId } : null,
      turnId, // keeps counting in co-op too, so turn ids never repeat after switching games
      startedAt: now,
      solved: newMatch ? 0 : room.solved ?? 0,
      updatedAt: now,
    },
  };
}

/** Host ends the match between rounds (how an unlimited match finishes). */
export function endMatch(room, { uid, now }) {
  if (uid !== room.hostUid || room.status !== 'roundOver') return null;
  return { ...room, status: 'matchOver', updatedAt: now };
}

/** A player's own guesses (Race), or everyone's (Battle and Co-op share one board). */
export function visibleGuesses(room, uid) {
  const all = room.guesses ?? [];
  return isRace(room) ? all.filter((g) => g.uid === uid) : all;
}

/**
 * The board as a solo-style game state (for coloring and hard mode).
 * In Race it's `uid`'s own board.
 */
export function sharedState(room, answers, uid) {
  const answer = answers[room.seed] ?? '';
  const guesses = visibleGuesses(room, uid).map((g) => g.word);
  return {
    answer, guesses, hard: !!room.settings.hard, infinite: true, current: '', status: 'playing',
    evaluations: guesses.map((g) => evaluateGuess(g, answer)),
  };
}

/**
 * Check a guess before sending it (also run inside the transaction).
 * @returns {null | 'turn' | 'short' | 'invalid' | 'repeat' | string} null if OK, else an error
 */
export function guessError(room, { uid, word, answers, valid }) {
  if (room.status !== 'playing' || !room.players[uid]) return 'turn';
  if (hasTurns(room) && room.turn?.uid !== uid) return 'turn';
  if (word.length < WORD_LENGTH) return 'short';
  if (!valid.has(word)) return 'invalid';
  // In co-op two teammates can easily send the same word at once.
  if (isCoop(room) && room.guesses.some((g) => g.word === word)) return 'repeat';
  if (isRace(room) && visibleGuesses(room, uid).some((g) => g.word === word)) return 'repeat';
  if (room.settings.hard) {
    const reason = hardModeViolation(sharedState(room, answers, uid), word);
    if (reason) return reason;
  }
  return null;
}

export function applyGuess(room, { uid, word, turnId, answers, valid, now }) {
  if (hasTurns(room) && room.turn?.id !== turnId) return { error: 'turn' };
  const error = guessError(room, { uid, word, answers, valid });
  if (error) return { error };
  const guesses = [...room.guesses, { uid, word }];
  const last = !isUnlimited(room) && room.round >= room.settings.rounds;
  if (isCoop(room)) {
    if (word !== answers[room.seed]) return { room: { ...room, guesses, updatedAt: now } };
    return { room: { ...room, guesses, status: last ? 'matchOver' : 'roundOver', winner: uid, solved: (room.solved ?? 0) + 1, endedAt: now, updatedAt: now } };
  }
  if (isRace(room)) {
    if (word !== answers[room.seed]) return { room: { ...room, guesses, updatedAt: now } };
    const players = { ...room.players, [uid]: { ...room.players[uid], score: room.players[uid].score + 1 } };
    return { room: { ...room, guesses, players, status: last ? 'matchOver' : 'roundOver', winner: uid, endedAt: now, updatedAt: now } };
  }
  if (word === answers[room.seed]) {
    const players = { ...room.players, [uid]: { ...room.players[uid], score: room.players[uid].score + 1 } };
    return { room: { ...room, guesses, players, status: last ? 'matchOver' : 'roundOver', winner: uid, turn: null, updatedAt: now } };
  }
  // A guess ends any run of timeouts.
  const { misses, ...me } = room.players[uid];
  const passed = passTurn({ ...room, players: { ...room.players, [uid]: me } }, uid, now);
  return { room: { ...room, guesses, players: passed.players, turn: passed.turn, updatedAt: now } };
}

/**
 * Time ran out: skip to the next player. Null if the turn already moved on.
 * A timeout (not an away player being skipped) counts toward a sit-out:
 * MISSES_TO_SIT_OUT in a row and that player sits out their next turn.
 */
export function skipTurn(room, { turnId, now, timedOut = true }) {
  if (room.status !== 'playing' || room.turn?.id !== turnId) return null;
  const uid = room.turn.uid;
  let base = room;
  if (timedOut && hasTurns(room) && room.players[uid]) {
    const misses = (room.players[uid].misses ?? 0) + 1;
    const p = misses >= MISSES_TO_SIT_OUT ? { ...room.players[uid], misses: 0, sitOut: true } : { ...room.players[uid], misses };
    base = { ...room, players: { ...room.players, [uid]: p } };
  }
  const passed = passTurn(base, uid, now);
  return { ...base, players: passed.players, turn: passed.turn, updatedAt: now };
}

/** Players sorted by score, for the scoreboard. */
export function standings(room) {
  return room.order
    .map((uid) => ({ uid, ...room.players[uid] }))
    .sort((a, b) => b.score - a.score || room.order.indexOf(a.uid) - room.order.indexOf(b.uid));
}

/** Match winners (more than one on a tie). */
export function matchWinners(room) {
  const top = Math.max(0, ...Object.values(room.players).map((p) => p.score));
  return top > 0 ? room.order.filter((u) => room.players[u].score === top) : [];
}

/** Rooms worth listing in the lobby browser. */
export function listable(room, now) {
  return room.public && room.status === 'lobby' && room.order.length < room.settings.maxPlayers
    && presentPlayers(room, now).length > 0;
}

/**
 * This player's result for a finished match, for their stats. Null if the
 * match isn't over or they weren't in it.
 * A win means the top score alone; a shared top score is a tie.
 */
export function matchResult(room, uid) {
  if (room.status !== 'matchOver' || !room.players[uid] || isCoop(room)) return null;
  const mine = room.players[uid].score;
  const winners = matchWinners(room);
  return {
    mode: 'battle',
    match: `${room.code}-${room.seed}-${room.round}`,
    won: winners.length === 1 && winners[0] === uid,
    rounds: mine,
    at: room.updatedAt,
    opponents: room.order.filter((u) => u !== uid).map((u) => {
      const p = room.players[u];
      return { uid: u, name: p.name, color: p.color, result: Math.sign(mine - p.score) };
    }),
  };
}

/**
 * A co-op word the team just found, for every teammate's stats. Null unless
 * this round was a co-op win and `uid` is in the room.
 */
export function coopResult(room, uid) {
  if (!isCoop(room) || !room.winner || !room.players[uid] || room.status === 'playing' || room.status === 'lobby') return null;
  return {
    mode: 'coop',
    word: `${room.code}-${room.seed}-${room.round}`,
    guesses: room.guesses.length,
    ms: Math.max(0, (room.endedAt ?? room.updatedAt) - (room.startedAt ?? room.updatedAt)),
  };
}

/** Guesses each player made this round (co-op team strip and solved sheet). */
export function guessCounts(room) {
  const counts = Object.fromEntries(room.order.map((u) => [u, 0]));
  for (const g of room.guesses ?? []) if (g.uid in counts) counts[g.uid]++;
  return counts;
}

/**
 * Race: how far each player has got, without their letters.
 * best = the evaluation of their best row so far (most greens, then most
 * yellows; the earlier row on a tie), or null before their first guess.
 * @returns {{[uid: string]: {count: number, best: string[] | null}}}
 */
export function raceProgress(room, answers) {
  const answer = answers[room.seed] ?? '';
  const score = (ev) => ev.filter((s) => s === 'correct').length * 10 + ev.filter((s) => s === 'present').length;
  const out = Object.fromEntries(room.order.map((u) => [u, { count: 0, best: null }]));
  for (const g of room.guesses ?? []) {
    const p = out[g.uid];
    if (!p) continue;
    p.count++;
    const ev = evaluateGuess(g.word, answer);
    if (!p.best || score(ev) > score(p.best)) p.best = ev;
  }
  return out;
}
