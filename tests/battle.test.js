import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWERS, VALID } from '../js/words.js';
import {
  createRoom, joinRoom, leaveRoom, claimHost, updateSettings, startRound, applyGuess, skipTurn,
  nextTurnUid, guessError, sharedState, standings, matchWinners, listable, makeCode, normalizeCode,
  cleanSettings, COLORS, AWAY_MS, replacePlayer, passTurn,
} from '../js/battle/logic.js';

const SEED = ANSWERS.indexOf('lemon');
const ctx = { answers: ANSWERS, valid: VALID };
const T = 1_000_000;

function roomOf(names, now = T) {
  let room = createRoom({ code: 'KQ7P', uid: names[0], name: names[0], now });
  for (const n of names.slice(1)) room = joinRoom(room, { uid: n, name: n, now }).room;
  return room;
}
const guess = (room, uid, word, now = T) => applyGuess(room, { uid, word, turnId: room.turn.id, ...ctx, now });

test('room codes and names', () => {
  assert.match(makeCode(), /^[A-Z2-9]{4}$/);
  assert.equal(normalizeCode(' kq7p '), 'KQ7P');
  assert.equal(normalizeCode('KQ0P'), null, 'no look-alike characters');
  assert.equal(normalizeCode('ABC'), null);
  assert.deepEqual(cleanSettings({ turnSecs: 2, rounds: 99, maxPlayers: '4', hard: 1 }), { game: 'battle', turnSecs: 5, rounds: 10, maxPlayers: 4, hard: true });
});

test('joining: colors, max players, already started, rejoin', () => {
  let room = roomOf(['mia', 'you', 'kai']);
  assert.deepEqual(room.order, ['mia', 'you', 'kai']);
  assert.deepEqual(room.order.map((u) => room.players[u].color), COLORS.slice(0, 3));
  room = updateSettings(room, { uid: 'mia', patch: { maxPlayers: 3 }, now: T });
  assert.equal(joinRoom(room, { uid: 'ben', name: 'Ben', now: T }).error, 'full');
  assert.equal(updateSettings(room, { uid: 'you', patch: { maxPlayers: 8 }, now: T }), null, 'only the host');
  assert.equal(updateSettings(room, { uid: 'mia', patch: { maxPlayers: 2 }, now: T }).settings.maxPlayers, 3, "can't go below players in the room");

  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(joinRoom(room, { uid: 'ben', name: 'Ben', now: T }).error, 'started');
  const back = joinRoom(room, { uid: 'kai', name: 'Kai2', now: T + 5 }).room;
  assert.equal(back.players.kai.name, 'Kai2');
  assert.equal(back.players.kai.seen, T + 5);
});

test('start needs the host and two players; scores reset; first turn rotates', () => {
  const solo = roomOf(['mia']);
  assert.equal(startRound(solo, { uid: 'mia', seed: SEED, now: T }).error, 'players');
  let room = roomOf(['mia', 'you', 'kai']);
  assert.equal(startRound(room, { uid: 'you', seed: SEED, now: T }).error, 'host');
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.status, 'playing');
  assert.equal(room.round, 1);
  assert.equal(room.turn.uid, 'mia');
  assert.equal(startRound(room, { uid: 'mia', seed: SEED, now: T }).error, 'state', "can't restart mid-round");

  room = guess(room, 'mia', 'crane').room;
  room = guess(room, 'you', 'lemon').room;
  assert.equal(room.status, 'roundOver');
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.round, 2);
  assert.equal(room.turn.uid, 'you', 'round 2 starts with the second player');
  assert.deepEqual(room.guesses, []);
  assert.equal(room.players.you.score, 1, 'scores carry between rounds');
});

test('turns go around in order; only the current player can guess', () => {
  let room = startRound(roomOf(['mia', 'you', 'kai']), { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(guess(room, 'you', 'crane').error, 'turn');
  room = guess(room, 'mia', 'crane').room;
  assert.equal(room.turn.uid, 'you');
  room = guess(room, 'you', 'pious').room;
  room = guess(room, 'kai', 'thumb').room;
  assert.equal(room.turn.uid, 'mia', 'wraps around');
  assert.deepEqual(room.guesses.map((g) => g.uid), ['mia', 'you', 'kai']);
  assert.equal(guess(room, 'mia', 'cra').error, 'short');
  assert.equal(guess(room, 'mia', 'zzzzz').error, 'invalid');
  const stale = applyGuess(room, { uid: 'mia', word: 'motel', turnId: room.turn.id - 1, ...ctx, now: T });
  assert.equal(stale.error, 'turn', 'a guess for an old turn is rejected');
});

test('timeout skips to the next player, once', () => {
  let room = startRound(roomOf(['mia', 'you']), { uid: 'mia', seed: SEED, now: T }).room;
  const id = room.turn.id;
  room = skipTurn(room, { turnId: id, now: T });
  assert.equal(room.turn.uid, 'you');
  assert.equal(skipTurn(room, { turnId: id, now: T }), null, 'a second skip for the same turn does nothing');
});

test('players who stop sending heartbeats are skipped', () => {
  let room = roomOf(['mia', 'you', 'kai']);
  room = { ...room, players: { ...room.players, you: { ...room.players.you, seen: T - AWAY_MS - 1 } } };
  assert.equal(nextTurnUid(room, 'mia', T), 'kai');
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = guess(room, 'mia', 'crane').room;
  assert.equal(room.turn.uid, 'kai');
});

test('winning: score, round over, match over, standings', () => {
  let room = roomOf(['mia', 'you']);
  room = updateSettings(room, { uid: 'mia', patch: { rounds: 2 }, now: T });
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = guess(room, 'mia', 'lemon').room;
  assert.equal(room.status, 'roundOver');
  assert.equal(room.winner, 'mia');
  assert.equal(room.turn, null);
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = guess(room, 'you', 'lemon').room;
  assert.equal(room.status, 'matchOver');
  assert.deepEqual(matchWinners(room), ['mia', 'you'], 'a tie');
  assert.deepEqual(standings(room).map((p) => p.score), [1, 1]);
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.round, 1, 'play again starts a new match');
  assert.equal(room.players.mia.score, 0);
});

test('hard mode uses everyone\'s hints', () => {
  let room = roomOf(['mia', 'you']);
  room = updateSettings(room, { uid: 'mia', patch: { hard: true }, now: T });
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = guess(room, 'mia', 'motel').room; // L, E, M, O all revealed
  assert.match(guessError(room, { uid: 'you', word: 'crane', ...ctx }), /must/);
  assert.equal(guessError(room, { uid: 'you', word: 'melon', ...ctx }), null);
  assert.equal(sharedState(room, ANSWERS).evaluations.length, 1);
});

test('leaving: host moves on, turn moves on, last one out deletes the room', () => {
  let room = startRound(roomOf(['mia', 'you', 'kai']), { uid: 'mia', seed: SEED, now: T }).room;
  room = leaveRoom(room, { uid: 'mia', now: T }).room;
  assert.equal(room.hostUid, 'you');
  assert.equal(room.turn.uid, 'you');
  assert.deepEqual(room.order, ['you', 'kai']);
  room = leaveRoom(room, { uid: 'kai', now: T }).room;
  assert.equal(room.status, 'roundOver', 'alone mid-round: the round ends');
  assert.equal(leaveRoom(room, { uid: 'you', now: T }).room, null);
});

test('a quiet host is replaced by the first present player', () => {
  let room = roomOf(['mia', 'you', 'kai']);
  room = { ...room, players: { ...room.players, mia: { ...room.players.mia, seen: T - AWAY_MS - 1 } } };
  assert.equal(claimHost(room, { uid: 'kai', now: T }), null, 'kai is not first in line');
  assert.equal(claimHost(room, { uid: 'you', now: T }).hostUid, 'you');
});

test('lobby browser lists open public rooms only', () => {
  const room = roomOf(['mia', 'you']);
  assert.ok(listable(room, T));
  assert.ok(!listable({ ...room, public: false }, T));
  assert.ok(!listable({ ...room, status: 'playing' }, T));
  assert.ok(!listable(room, T + AWAY_MS + 1), 'everyone gone');
  assert.ok(!listable({ ...room, settings: { ...room.settings, maxPlayers: 2 } }, T), 'full');
});

test('match result: win, tie, per-opponent record', async () => {
  const { matchResult } = await import('../js/battle/logic.js');
  let room = roomOf(['mia', 'you', 'kai']);
  room = updateSettings(room, { uid: 'mia', patch: { rounds: 1 }, now: T });
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(matchResult(room, 'you'), null, 'not over yet');
  room = guess(room, 'mia', 'crane').room;
  room = guess(room, 'you', 'lemon').room;
  const r = matchResult(room, 'you');
  assert.equal(r.won, true);
  assert.equal(r.rounds, 1);
  assert.deepEqual(r.opponents.map((o) => [o.uid, o.result]), [['mia', 1], ['kai', 1]]);
  assert.equal(matchResult(room, 'mia').won, false);
  assert.deepEqual(matchResult(room, 'mia').opponents.map((o) => o.result), [-1, 0], 'lost to you, tied with kai');
  assert.equal(matchResult(room, 'ben'), null);

  const tie = { ...room, players: { ...room.players, mia: { ...room.players.mia, score: 1 } } };
  assert.equal(matchResult(tie, 'you').won, false, 'a shared top score is not a win');
});

test('battle stats: record once, streaks, rivals, merge', async () => {
  const { emptyStats, recordGame, rivalList, MAX_RIVALS } = await import('../js/stats.js');
  const { mergeStats } = await import('../js/sync.js');
  const res = (match, won, at, opps) => ({ mode: 'battle', match, won, rounds: won ? 2 : 1, at, opponents: opps });
  const mia = (result) => ({ uid: 'mia', name: 'Mia', color: '#f472b6', result });
  let s = emptyStats();
  s = recordGame(s, res('A', true, 1, [mia(1)]));
  assert.equal(recordGame(s, res('A', true, 1, [mia(1)])), s, 'same match is ignored');
  s = recordGame(s, res('B', true, 2, [mia(1), { uid: 'kai', name: 'Kai', color: '#60a5fa', result: 0 }]));
  s = recordGame(s, res('C', false, 3, [{ ...mia(-1), name: 'Mia2' }]));
  const b = s.battle;
  assert.deepEqual([b.played, b.wins, b.roundsWon, b.currentStreak, b.maxStreak], [3, 2, 5, 0, 2]);
  assert.deepEqual(rivalList(b).map((r) => [r.uid, r.name, r.wins, r.losses]), [['mia', 'Mia2', 2, 1], ['kai', 'Kai', 0, 0]]);

  let other = emptyStats();
  other = recordGame(other, res('D', true, 10, [mia(1)]));
  const m = mergeStats(s, other).battle;
  assert.deepEqual([m.played, m.wins, m.currentStreak, m.maxStreak, m.lastMatch], [4, 3, 1, 2, 'D']);
  assert.deepEqual([m.rivals.mia.wins, m.rivals.mia.losses, m.rivals.mia.last], [3, 1, 10]);
  assert.deepEqual(mergeStats({ daily: s.daily, random: s.random }, s).battle.played, 3, 'old stats without battle');

  let many = emptyStats();
  for (let i = 0; i < MAX_RIVALS + 5; i++) many = recordGame(many, res('m' + i, true, i, [{ uid: 'u' + i, name: 'P', color: '#fff', result: 1 }]));
  assert.equal(Object.keys(many.battle.rivals).length, MAX_RIVALS, 'only recent rivals kept');
  assert.ok(many.battle.rivals['u' + (MAX_RIVALS + 4)] && !many.battle.rivals.u0);
});

test('rounds: unlimited by default, stepper goes 1…10 then ∞, host ends the match', async () => {
  const { stepSetting, atLimit, endMatch, UNLIMITED } = await import('../js/battle/logic.js');
  assert.equal(stepSetting('rounds', 10, 1), UNLIMITED);
  assert.equal(stepSetting('rounds', UNLIMITED, -1), 10);
  assert.equal(stepSetting('rounds', UNLIMITED, 1), UNLIMITED);
  assert.equal(stepSetting('rounds', 1, -1), 1);
  assert.ok(atLimit('rounds', UNLIMITED, 1) && atLimit('rounds', 1, -1) && !atLimit('rounds', 10, 1));
  assert.equal(stepSetting('turnSecs', 60, 1), 60);
  assert.equal(stepSetting('turnSecs', 10, -1), 5);
  assert.equal(cleanSettings({ rounds: 0 }).rounds, UNLIMITED);

  let room = roomOf(['mia', 'you']);
  assert.equal(room.settings.rounds, UNLIMITED);
  for (let r = 1; r <= 12; r++) {
    room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
    room = guess(room, room.turn.uid, 'lemon').room;
    assert.equal(room.status, 'roundOver', `round ${r} doesn't end the match`);
  }
  assert.equal(endMatch(room, { uid: 'you', now: T }), null, 'only the host');
  room = endMatch(room, { uid: 'mia', now: T });
  assert.equal(room.status, 'matchOver');
  assert.deepEqual(standings(room).map((p) => p.score), [6, 6]);
  assert.equal(endMatch(room, { uid: 'mia', now: T }), null, 'already over');
});

test('away players (app closed or in the background) are skipped; rejoining clears it', async () => {
  const { isActive } = await import('../js/battle/logic.js');
  let room = roomOf(['mia', 'you', 'kai']);
  room = { ...room, players: { ...room.players, you: { ...room.players.you, away: true } } };
  assert.ok(!isActive(room, 'you', T));
  assert.equal(nextTurnUid(room, 'mia', T), 'kai');
  assert.equal(claimHost({ ...room, hostUid: 'you' }, { uid: 'mia', now: T }), null, "away isn't gone: host stays");
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = skipTurn(room, { turnId: room.turn.id, now: T });
  assert.equal(room.turn.uid, 'kai');
  assert.equal(joinRoom(room, { uid: 'you', name: 'you', now: T }).room.players.you.away, false);
});

test('co-op: no turns, anyone guesses, no repeats, unlimited guesses, team result', async () => {
  const { coopResult, guessCounts, endMatch, isCoop, matchResult } = await import('../js/battle/logic.js');
  let room = roomOf(['mia', 'you', 'kai']);
  assert.equal(updateSettings(room, { uid: 'mia', patch: { game: 'chess' }, now: T }).settings.game, 'battle');
  room = updateSettings(room, { uid: 'mia', patch: { game: 'coop' }, now: T });
  assert.ok(isCoop(room));
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.turn, null);
  assert.equal(room.startedAt, T);
  const g = (r, uid, word, now = T) => applyGuess(r, { uid, word, turnId: null, ...ctx, now });
  room = g(room, 'kai', 'crane').room;
  room = g(room, 'kai', 'slate').room;
  assert.equal(g(room, 'you', 'crane').error, 'repeat');
  assert.equal(g(room, 'ben', 'thumb').error, 'turn', 'not in the room');
  for (const w of ['thumb', 'pious', 'dough', 'fjord', 'world']) room = g(room, 'you', w).room;
  assert.equal(room.status, 'playing', 'more than 6 guesses is fine');
  assert.equal(coopResult(room, 'you'), null, 'not solved yet');
  room = g(room, 'mia', 'lemon', T + 90_000).room;
  assert.equal(room.status, 'roundOver');
  assert.equal(room.winner, 'mia');
  assert.equal(room.solved, 1);
  assert.deepEqual(guessCounts(room), { mia: 1, you: 5, kai: 2 });
  assert.deepEqual(coopResult(room, 'kai'), { mode: 'coop', word: `KQ7P-${SEED}-1`, guesses: 8, ms: 90_000 });
  assert.equal(matchResult(room, 'kai'), null, "co-op doesn't count as a battle match");

  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.round, 2);
  room = leaveRoom(leaveRoom(room, { uid: 'kai', now: T }).room, { uid: 'you', now: T }).room;
  assert.equal(room.status, 'playing', 'co-op can go on alone');
  room = g(room, 'mia', 'lemon').room;
  room = endMatch(room, { uid: 'mia', now: T });
  assert.equal(room.status, 'matchOver');
  assert.equal(room.solved, 2);
});

test('account switch: the new uid takes over the old seat', () => {
  let room = createRoom({ code: 'ABCD', uid: 'old', name: 'Kar', now: T });
  room = joinRoom(room, { uid: 'bob', name: 'Bob', now: T }).room;
  room = joinRoom(room, { uid: 'new', name: 'Kar', now: T + 5 }).room;
  const color = room.players.old.color;
  const next = replacePlayer(room, { uid: 'new', oldUid: 'old', now: T + 6 });
  assert.deepEqual(next.order, ['new', 'bob']);
  assert.equal(next.hostUid, 'new');
  assert.equal(next.players.new.color, color);
  assert.equal(next.players.old, undefined);
  assert.equal(Object.keys(next.players).length, 2);
  assert.equal(replacePlayer(next, { uid: 'new', oldUid: 'old', now: T + 7 }), null, 'nothing left to move');
});

test('account switch mid-round keeps turn, guesses and score', () => {
  let room = createRoom({ code: 'ABCD', uid: 'old', name: 'Kar', now: T });
  room = joinRoom(room, { uid: 'bob', name: 'Bob', now: T }).room;
  room = { ...startRound(room, { uid: 'old', seed: SEED, now: T }).room, guesses: [{ uid: 'old', word: 'crane' }] };
  room = { ...room, players: { ...room.players, old: { ...room.players.old, score: 3 }, new: { name: 'Kar', color: '#000', score: 0, seen: T } }, order: [...room.order, 'new'], turn: { uid: 'old', id: 4 } };
  const next = replacePlayer(room, { uid: 'new', oldUid: 'old', now: T + 1 });
  assert.equal(next.turn.uid, 'new');
  assert.equal(next.guesses[0].uid, 'new');
  assert.equal(next.players.new.score, 3);
});

function three() {
  let room = createRoom({ code: 'ABCD', uid: 'a', name: 'A', now: T });
  room = joinRoom(room, { uid: 'b', name: 'B', now: T }).room;
  room = joinRoom(room, { uid: 'c', name: 'C', now: T }).room;
  return startRound(room, { uid: 'a', seed: SEED, now: T }).room; // a goes first
}
const timeout = (room) => skipTurn(room, { turnId: room.turn.id, now: T });
const play = (room, word) => applyGuess(room, { uid: room.turn.uid, word, turnId: room.turn.id, ...ctx, now: T }).room;

test('two timeouts in a row: that player sits out their next turn', () => {
  let room = three();
  room = timeout(room); // a misses (1)
  assert.equal(room.turn.uid, 'b');
  room = play(room, 'crane'); room = play(room, 'slate'); // b, c
  assert.equal(room.turn.uid, 'a');
  room = timeout(room); // a misses (2) -> sits out next time
  assert.equal(room.players.a.sitOut, true);
  room = play(room, 'pious'); // b
  room = play(room, 'thumb'); // c -> a is passed over
  assert.equal(room.turn.uid, 'b');
  assert.deepEqual(room.turn.satOut, ['a']);
  assert.equal(room.players.a.sitOut, false);
  room = play(room, 'mound'); room = play(room, 'fight'); // b, c -> a is back
  assert.equal(room.turn.uid, 'a');
  assert.equal(room.turn.satOut, undefined);
});

test('a guess between timeouts resets the count', () => {
  let room = three();
  room = timeout(room); // a: 1
  room = play(room, 'crane'); room = play(room, 'slate');
  room = play(room, 'pious'); // a guesses: reset
  assert.equal(room.players.a.misses, undefined);
  room = play(room, 'thumb'); room = play(room, 'mound');
  room = timeout(room); // a: 1 again
  assert.equal(room.players.a.sitOut, undefined);
  assert.equal(room.players.a.misses, 1);
});

test('skipping an away player does not count as a timeout', () => {
  let room = three();
  room = skipTurn(room, { turnId: room.turn.id, now: T, timedOut: false });
  assert.equal(room.players.a.misses, undefined);
});

test('two players: the one sitting out is passed and the other goes again', () => {
  let room = createRoom({ code: 'ABCD', uid: 'a', name: 'A', now: T });
  room = joinRoom(room, { uid: 'b', name: 'B', now: T }).room;
  room = startRound(room, { uid: 'a', seed: SEED, now: T }).room;
  room = timeout(room); room = timeout(room); // a 1, b 1
  room = timeout(room); // a 2 -> sits out
  assert.equal(room.turn.uid, 'b');
  room = play(room, 'crane'); // b guesses, a passed over -> b again
  assert.equal(room.turn.uid, 'b');
  assert.deepEqual(room.turn.satOut, ['a']);
  room = play(room, 'slate');
  assert.equal(room.turn.uid, 'a');
});

test('everyone else sitting out: the next of them plays anyway', () => {
  let room = three();
  room = { ...room, players: { ...room.players, b: { ...room.players.b, sitOut: true }, c: { ...room.players.c, sitOut: true } } };
  room = { ...room, players: { ...room.players, a: { ...room.players.a, seen: T - AWAY_MS * 2 } } }; // a left
  const { turn, players } = passTurn(room, 'a', T);
  assert.equal(turn.uid, 'b');
  assert.equal(players.b.sitOut, false);
  assert.equal(players.c.sitOut, false);
});

test('timeouts and sit-outs reset with the next word', () => {
  let room = three();
  room = timeout(room);
  room = { ...room, players: { ...room.players, b: { ...room.players.b, sitOut: true } }, status: 'roundOver' };
  room = startRound(room, { uid: 'a', seed: SEED, now: T }).room;
  assert.equal(room.players.a.misses, undefined);
  assert.equal(room.players.b.sitOut, undefined);
});

test('race: no turns, own boards, first to solve wins', async () => {
  const { raceProgress, visibleGuesses, matchResult } = await import('../js/battle/logic.js');
  let room = roomOf(['mia', 'you', 'kai']);
  room = updateSettings(room, { uid: 'mia', patch: { game: 'race', rounds: 2 }, now: T });
  assert.equal(room.settings.game, 'race');
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.turn, null, 'no turns in race');

  const g = (r, uid, word) => applyGuess(r, { uid, word, turnId: null, ...ctx, now: T + 1 });
  room = g(room, 'you', 'crane').room;
  room = g(room, 'you', 'melon').room;
  room = g(room, 'kai', 'crane').room; // same word as someone else is fine: boards are separate
  assert.equal(g(room, 'you', 'crane').error, 'repeat', 'but not your own word twice');
  assert.equal(room.status, 'playing');

  assert.deepEqual(visibleGuesses(room, 'you').map((x) => x.word), ['crane', 'melon']);
  assert.deepEqual(visibleGuesses(room, 'kai').map((x) => x.word), ['crane']);
  assert.deepEqual(sharedState(room, ANSWERS, 'mia').guesses, [], "mia's board is empty");

  const prog = raceProgress(room, ANSWERS);
  assert.equal(prog.you.count, 2);
  assert.equal(prog.mia.best, null);
  // melon vs lemon: E, O and N are in place (3 greens); crane has 1.
  assert.equal(prog.you.best.filter((s) => s === 'correct').length, 3, 'melon beats crane');

  room = g(room, 'mia', 'lemon').room;
  assert.equal(room.status, 'roundOver');
  assert.equal(room.winner, 'mia');
  assert.equal(room.players.mia.score, 1);

  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  assert.equal(room.guesses.length, 0);
  room = g(room, 'kai', 'lemon').room;
  assert.equal(room.status, 'matchOver');
  assert.equal(matchResult(room, 'kai').won, false, 'tied 1-1 with mia');
});

test('race hard mode only uses your own hints', () => {
  let room = roomOf(['mia', 'you']);
  room = updateSettings(room, { uid: 'mia', patch: { game: 'race', hard: true }, now: T });
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = applyGuess(room, { uid: 'mia', word: 'lemur', turnId: null, ...ctx, now: T }).room;
  assert.equal(guessError(room, { uid: 'you', word: 'crane', ...ctx }), null, "mia's hints don't bind you");
  assert.notEqual(guessError(room, { uid: 'mia', word: 'crane', ...ctx }), null, 'but they bind mia');
});

test('race: the last player left mid-round ends the round', () => {
  let room = roomOf(['mia', 'you']);
  room = updateSettings(room, { uid: 'mia', patch: { game: 'race' }, now: T });
  room = startRound(room, { uid: 'mia', seed: SEED, now: T }).room;
  room = leaveRoom(room, { uid: 'you', now: T }).room;
  assert.equal(room.status, 'roundOver');
});
