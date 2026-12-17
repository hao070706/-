import test from 'node:test';
import assert from 'node:assert/strict';
import {
  openDatabase, insertTelemetry, listDevices, listTelemetry,
  setDeviceOnline, resetSeqBaseline, markSeqAnomaly, markClockSkew,
  markTimedOutDevices, saveParamSet, ackParamSet, getLatestParams,
  addEvent, listEvents, pruneTelemetry, pruneEvents, pruneParamSets
} from '../src/db.js';

function makeFrame(seq, ts = Date.now(), pos = 10) {
  return {
    v: 1, ts, seq, deviceId: 'DEV-1', state: 'RUN',
    imu: { ax: 0, ay: 0, az: 9.81, pitch: 0.5, roll: 0 },
    ball: { pos, vel: 1.2 },
    ctrl: { servo: 1500, pwmL: 0, pwmR: 0 },
    batt: 3.9
  };
}

test('insertTelemetry updates device_state and resetSeqBaseline clears seq', () => {
  const db = openDatabase(':memory:');
  const now = 1_765_022_400_000;
  insertTelemetry(db, 'DEV-1', makeFrame(5, now, 12.5), now);
  let [dev] = listDevices(db);
  assert.equal(dev.online, 1);
  assert.equal(dev.lastSeq, 5);
  assert.equal(dev.rxCount, 1);

  resetSeqBaseline(db, 'DEV-1');
  [dev] = listDevices(db);
  assert.equal(dev.lastSeq, null);
  assert.equal(dev.lastTs, null);

  markSeqAnomaly(db, 'DEV-1');
  markClockSkew(db, 'DEV-1');
  [dev] = listDevices(db);
  assert.equal(dev.seqAnomaly, 1);
  assert.equal(dev.clockSkew, 1);
  db.close();
});

test('markTimedOutDevices marks stale online devices offline', () => {
  const db = openDatabase(':memory:');
  const t0 = 1_765_022_400_000;
  insertTelemetry(db, 'DEV-OLD', makeFrame(1, t0), t0);
  insertTelemetry(db, 'DEV-NEW', makeFrame(1, t0 + 10_000), t0 + 10_000);
  setDeviceOnline(db, 'DEV-OFF', false, t0);

  const timedOut = markTimedOutDevices(db, t0 + 20_000, 15_000);
  assert.deepEqual(timedOut, ['DEV-OLD']);

  const byId = Object.fromEntries(listDevices(db).map((d) => [d.deviceId, d]));
  assert.equal(byId['DEV-OLD'].online, 0);
  assert.equal(byId['DEV-NEW'].online, 1);
  assert.equal(byId['DEV-OFF'].online, 0);
  db.close();
});

test('saveParamSet and ackParamSet handle matched and unknown requestIds', () => {
  const db = openDatabase(':memory:');
  const now = 1_765_022_400_000;
  saveParamSet(db, 'DEV-1', 'r-1', { kp: 2.5 }, now);
  ackParamSet(db, 'r-unknown', true, null, now + 50);
  let latest = getLatestParams(db, 'DEV-1');
  assert.equal(latest.accepted, null);

  ackParamSet(db, 'r-1', true, null, now + 100);
  latest = getLatestParams(db, 'DEV-1');
  assert.equal(latest.accepted, 1);
  assert.equal(latest.ackAt, now + 100);
  db.close();
});

test('prune helpers cap telemetry, events, and param_sets', () => {
  const db = openDatabase(':memory:');
  const now = 1_765_022_400_000;
  for (let i = 1; i <= 15; i++) {
    insertTelemetry(db, 'DEV-1', makeFrame(i, now + i * 50), now + i * 50);
    addEvent(db, 'DEV-1', { ts: now + i, level: 'INFO', code: `E${i}`, msg: 'm' });
    saveParamSet(db, 'DEV-1', `r-${i}`, { kp: 1 }, now + i);
  }
  pruneTelemetry(db, 5);
  pruneEvents(db, 4);
  pruneParamSets(db, 3);

  assert.equal(listTelemetry(db, 'DEV-1', 100).length, 5);
  assert.equal(listEvents(db, 'DEV-1', 100).length, 4);
  const paramCount = db.prepare('SELECT COUNT(*) AS n FROM param_sets').get().n;
  assert.equal(paramCount, 3);
  db.close();
});
