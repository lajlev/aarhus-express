// Regression checks for the deterministic gambling rules and their expected return.
// This complements service/UI integration tests: games.js is pure and accepts a seeded RNG.
import assert from 'node:assert/strict';
import {
  BET, SCRATCH, SLOT, analyticRtp, eventStartProb, matchResult, mulberry32,
  oddsFor, rtpSim, scratchPlay, slotPlay,
} from '../src/systems/gambling/games.js';

const eq = (actual, expected, message) => assert.equal(actual, expected, message);

// Advertised RTP is consistent with the complete payout tables; betting odds retain a house margin.
assert.ok(Math.abs(analyticRtp(SCRATCH.table) - SCRATCH.rtp) < 1e-10);
assert.ok(Math.abs(analyticRtp(SLOT.table) - SLOT.rtp) < 1e-10);
for (const result of ['win', 'draw', 'loss']) {
  const p = BET.match.probs[result], odds = BET.match.odds[result];
  assert.ok(p * odds < 1, `configured ${result} wager has a house edge`);
  const derived = oddsFor(p);
  assert.ok(derived >= 1.2);
  assert.ok(Math.abs(derived * p - BET.margin) <= 0.025, `derived ${result} odds reflect the configured margin`);
}

// Seeded scratch outcomes are valid six-cell cards, and multiplier agrees with the winning symbol.
const scratchRng = mulberry32(421);
for (let i = 0; i < 2000; i++) {
  const result = scratchPlay(scratchRng);
  eq(result.cells.length, 6);
  assert.ok(result.cells.every((n) => Number.isInteger(n) && n >= 0 && n < SCRATCH.symbols.length));
  if (result.mult > 0) {
    eq(result.cells.filter((n) => n === result.winSymbol).length, 3);
    eq(result.mult, SCRATCH.table.find((row) => row[0] === result.mult)[0]);
  } else {
    assert.ok(result.cells.every((n) => result.cells.filter((m) => m === n).length < 3), 'losing card cannot show three matching symbols');
  }
}

// Slot line determines its multiplier. Near-miss decoration never changes a losing result into a win.
const slotRng = mulberry32(7291);
for (let i = 0; i < 5000; i++) {
  const result = slotPlay(slotRng);
  eq(result.line.length, 3);
  eq(result.reels.length, 3);
  assert.ok(result.reels.every((reel, x) => reel.length === 3 && reel[1] === result.line[x]));
  if (result.mult >= 2) {
    assert.ok(result.line.every((n) => n === result.line[0]));
    eq(result.line[0], SLOT.tripleOf[result.mult]);
  } else if (result.mult === 1) {
    eq(result.line.filter((n) => n === 5).length, 2, 'one-times payout needs exactly two crowns');
  } else {
    assert.ok(!result.line.every((n) => n === result.line[0]));
    assert.ok(result.line.filter((n) => n === 5).length < 2);
  }
  if (result.near) eq(result.mult, 0, 'near miss is still a loss');
}

// Empirical RTP catches accidental table/roll changes; wide tolerance avoids flaky RNG failures.
const scratchRtp = rtpSim(scratchPlay, 200000, mulberry32(818), 1);
const slotRtp = rtpSim(slotPlay, 200000, mulberry32(919), 1);
assert.ok(Math.abs(scratchRtp - SCRATCH.rtp) < 0.015, `scratch RTP ${scratchRtp}`);
assert.ok(Math.abs(slotRtp - SLOT.rtp) < 0.02, `slot RTP ${slotRtp}`);

for (const r of [0, 0.44, 0.45, 0.69, 0.7, 0.99]) {
  const result = matchResult(() => r);
  assert.ok(['win', 'draw', 'loss'].includes(result.result));
  if (result.result === 'draw') eq(result.agf, result.opp);
  if (result.result === 'win') assert.ok(result.agf > result.opp);
  if (result.result === 'loss') assert.ok(result.agf < result.opp);
}

// Scheduled-event market is bounded, honors cooldown, and rejects unsupported events.
eq(eventStartProb('not-a-city-event', 360, 600), 0);
const matchChance = eventStartProb('rain', 60, 600, {});
assert.ok(matchChance > 0 && matchChance < 1);
const cooldownChance = eventStartProb('rain', 60, 600, { rain: 99999 });
eq(cooldownChance, 0, 'active cooldown suppresses event-start market');
const longerWindowChance = eventStartProb('rain', 120, 600, {});
assert.ok(longerWindowChance >= matchChance, 'longer window cannot reduce start probability');

console.log(JSON.stringify({ ok: true, checks: 6, scratchRtp, slotRtp, matchChance, longerWindowChance }, null, 2));
