import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTopic, validateTelemetry, validateParams, validateAck,
  validateStatus, validateEvent
} from '../src/protocol.js';

function goodTelemetry() {
  return {
    v: 1, ts: Date.now(), seq: 1, deviceId: 'SIM-001', state: 'RUN',
    imu: { ax: 0, ay: 0, az: 9.81, pitch: 1.2, roll: -0.3 },
    ball: { pos: 12.5, vel: 0.8 },
    ctrl: { servo: 1520, pwmL: 120, pwmR: -115 },
    batt: 3.87
  };
}

test('parseTopic extracts deviceId for each topic kind', () => {
  assert.equal(parseTopic('dclab/v1/SIM-001/telemetry').telemetry, 'SIM-001');
  assert.equal(parseTopic('dclab/v1/SIM-001/status').status, 'SIM-001');
  assert.equal(parseTopic('dclab/v1/SIM-001/params/ack').ack, 'SIM-001');
  assert.equal(parseTopic('dclab/v1/SIM-001/event').event, 'SIM-001');
  assert.equal(parseTopic('dclab/v1/../telemetry').telemetry, null);
});

test('validateTelemetry accepts a valid frame', () => {
  assert.equal(validateTelemetry(goodTelemetry()).ok, true);
});

test('validateTelemetry rejects out-of-range and wrong version', () => {
  const bad = goodTelemetry();
  bad.imu.pitch = 120;
  assert.match(validateTelemetry(bad).error, /pitch/);
  const old = goodTelemetry();
  old.v = 2;
  assert.equal(validateTelemetry(old).ok, false);
});

test('validateParams enforces range, step and unknown keys', () => {
  const ok = { kp: 2.5, ki: 0.12, kd: 0.4, target: 0, rateHz: 20 };
  assert.equal(validateParams(ok).ok, true);
  assert.equal(validateParams({ ...ok, kp: 99 }).ok, false);
  assert.equal(validateParams({ ...ok, kp: 2.55 }).ok, false);
  assert.equal(validateParams({ ...ok, extra: 1 }).ok, false);
  assert.equal(validateParams({ kp: 1 }).ok, false);
});

test('validateAck requires reason when rejected', () => {
  assert.equal(validateAck({ v: 1, requestId: 'r-1', accepted: true }).ok, true);
  assert.equal(validateAck({ v: 1, requestId: 'r-1', accepted: false }).ok, false);
  assert.equal(validateAck({ v: 1, requestId: 'r-1', accepted: false, reason: 'kp' }).ok, true);
});

test('validateStatus and validateEvent', () => {
  assert.equal(validateStatus({ v: 1, online: true }).ok, true);
  assert.equal(validateStatus({ v: 1, online: 'yes' }).ok, false);
  assert.equal(validateEvent({ v: 1, level: 'WARN', code: 'X' }).ok, true);
  assert.equal(validateEvent({ v: 1, level: 'TRACE', code: 'X' }).ok, false);
});
