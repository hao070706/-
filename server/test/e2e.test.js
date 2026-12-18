import test from 'node:test';
import assert from 'node:assert/strict';
import mqtt from 'mqtt';
import WebSocket from 'ws';
import { startServer } from '../src/index.js';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTelemetry(deviceId, seq, pos = 12.3) {
  return {
    v: 1,
    ts: Date.now(),
    seq,
    deviceId,
    state: 'RUN',
    imu: { ax: 0, ay: 0, az: 9.81, pitch: 1.0, roll: 0 },
    ball: { pos, vel: 0.5 },
    ctrl: { servo: 1510, pwmL: 10, pwmR: -10 },
    batt: 3.9
  };
}

test('HTTP security: API key auth, CORS whitelist, topic injection, rollback, and rate limit', async () => {
  const srv = await startServer({
    host: '127.0.0.1',
    httpPort: 0,
    mqttPort: 0,
    dbFile: ':memory:',
    apiKey: 'secret-key-123',
    corsOrigins: 'http://allowed.local',
    rateLimitMax: 4,
    silent: true
  });
  const base = `http://127.0.0.1:${srv.httpPort}`;
  try {
    // 1. Health check exposes authRequired
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, true);

    // 2. CORS preflight: allowed vs disallowed
    const okCors = await fetch(`${base}/api/devices`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://allowed.local' }
    });
    assert.equal(okCors.status, 204);
    assert.equal(okCors.headers.get('access-control-allow-origin'), 'http://allowed.local');

    const badCors = await fetch(`${base}/api/devices`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://evil.example' }
    });
    assert.equal(badCors.status, 403);

    // 3. Topic injection via encoded # / / rejected with 400
    const injRes = await fetch(`${base}/api/devices/%23/params`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'secret-key-123' },
      body: JSON.stringify({ params: { kp: 2.5, ki: 0.12, kd: 0.4, target: 0, rateHz: 20 } })
    });
    assert.equal(injRes.status, 400);

    // 4. Missing / wrong API key returns 401
    const unauth = await fetch(`${base}/api/devices/DEV-1/params`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { kp: 2.5, ki: 0.12, kd: 0.4, target: 0, rateHz: 20 } })
    });
    assert.equal(unauth.status, 401);

    // 5. Two valid param updates + rollback
    const headers = { 'Content-Type': 'application/json', 'X-Api-Key': 'secret-key-123' };
    const p1 = { kp: 2.0, ki: 0.1, kd: 0.3, target: 10, rateHz: 20 };
    const p2 = { kp: 4.0, ki: 0.2, kd: 0.5, target: 30, rateHz: 10 };

    const r1 = await fetch(`${base}/api/devices/DEV-1/params`, { method: 'POST', headers, body: JSON.stringify({ params: p1 }) });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${base}/api/devices/DEV-1/params`, { method: 'POST', headers, body: JSON.stringify({ params: p2 }) });
    assert.equal(r2.status, 200);

    const rb = await fetch(`${base}/api/devices/DEV-1/params/rollback`, { method: 'POST', headers });
    assert.equal(rb.status, 200);
    const rbBody = await rb.json();
    assert.deepEqual(rbBody.params, p1);

    // 6. Rate limit kicks in on 5th write request (limit is 4)
    const r4 = await fetch(`${base}/api/devices/DEV-1/params`, { method: 'POST', headers, body: JSON.stringify({ params: p2 }) });
    assert.equal(r4.status, 200);
    const r5 = await fetch(`${base}/api/devices/DEV-1/params`, { method: 'POST', headers, body: JSON.stringify({ params: p2 }) });
    assert.equal(r5.status, 429);
  } finally {
    await srv.close();
  }
});

test('MQTT auth, device ACL isolation, dynamic rateHz, WS push, and heartbeat timeout', async () => {
  const srv = await startServer({
    host: '127.0.0.1',
    httpPort: 0,
    mqttPort: 0,
    dbFile: ':memory:',
    mqttToken: 'dev-secret',
    offlineTimeoutMs: 400,
    heartbeatIntervalMs: 150,
    silent: true
  });
  const base = `http://127.0.0.1:${srv.httpPort}`;
  let ws;
  let devClient;
  let badAuthClient;

  try {
    // 1. MQTT wrong token must be rejected
    await new Promise((resolve) => {
      badAuthClient = mqtt.connect(`mqtt://127.0.0.1:${srv.mqttPort}`, {
        clientId: 'SIM-BAD-sim',
        username: 'SIM-BAD',
        password: 'wrong-password',
        reconnectPeriod: 0
      });
      badAuthClient.once('error', (err) => {
        assert.match(err.message, /Not authorized|Bad username/i);
        resolve();
      });
    });
    badAuthClient.end(true);

    // 2. Connect WebSocket dashboard client
    const wsMessages = [];
    ws = new WebSocket(`ws://127.0.0.1:${srv.httpPort}/ws`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (data) => wsMessages.push(JSON.parse(data.toString('utf8'))));

    // 3. Connect authorized device SIM-A
    devClient = mqtt.connect(`mqtt://127.0.0.1:${srv.mqttPort}`, {
      clientId: 'SIM-A-sim',
      username: 'SIM-A',
      password: 'dev-secret',
      reconnectPeriod: 0
    });
    await new Promise((resolve, reject) => {
      devClient.once('connect', resolve);
      devClient.once('error', reject);
    });

    // 4. Device ACL: subscribing to wildcard '#' must be denied (SUBACK 0x80)
    const wildDenied = await new Promise((resolve) => {
      devClient.subscribe('#', { qos: 1 }, (err, g) => {
        resolve(Boolean(err) || (g && g[0]?.qos === 128));
      });
    });
    assert.equal(wildDenied, true);

    // Subscribing to own params/set must succeed
    const ownSub = await new Promise((resolve, reject) => {
      devClient.subscribe('dclab/v1/SIM-A/params/set', { qos: 1 }, (err, g) => (err ? reject(err) : resolve(g)));
    });
    assert.equal(ownSub[0].qos, 1);

    // 5. Publish status online + telemetry, verify WS receives telemetry
    devClient.publish('dclab/v1/SIM-A/status', JSON.stringify({ v: 1, online: true, ts: Date.now() }), { qos: 1 });
    await waitFor(() => wsMessages.some((m) => m.type === 'status' && m.deviceId === 'SIM-A' && m.data.online === true));
    devClient.publish('dclab/v1/SIM-A/telemetry', JSON.stringify(makeTelemetry('SIM-A', 1, 25.5)), { qos: 0 });
    await waitFor(() => wsMessages.some((m) => m.type === 'telemetry' && m.deviceId === 'SIM-A' && m.data.ball.pos === 25.5));

    // 6. Send params (rateHz=5 -> minInterval ~140ms) and have device ACK it
    const receivedParamPromise = new Promise((resolve) => {
      devClient.once('message', (topic, buf) => resolve({ topic, body: JSON.parse(buf.toString('utf8')) }));
    });
    const setRes = await fetch(`${base}/api/devices/SIM-A/params`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { kp: 3.0, ki: 0.1, kd: 0.4, target: 20, rateHz: 5 } })
    });
    assert.equal(setRes.status, 200);
    const { body: paramMsg } = await receivedParamPromise;
    devClient.publish('dclab/v1/SIM-A/params/ack', JSON.stringify({
      v: 1, ts: Date.now(), requestId: paramMsg.requestId, accepted: true, applied: paramMsg.params
    }), { qos: 1 });
    await waitFor(() => wsMessages.some((m) => m.type === 'params/ack' && m.data.requestId === paramMsg.requestId));

    // 7. Dynamic rateHz=5 throttling: send two frames back-to-back -> second must be dropped
    devClient.publish('dclab/v1/SIM-A/telemetry', JSON.stringify(makeTelemetry('SIM-A', 2, 26.0)), { qos: 0 });
    devClient.publish('dclab/v1/SIM-A/telemetry', JSON.stringify(makeTelemetry('SIM-A', 3, 27.0)), { qos: 0 });
    await waitFor(async () => {
      const h = await (await fetch(`${base}/api/health`)).json();
      return h.counters.rate_dropped >= 1;
    });

    // 8. Heartbeat timeout marks SIM-A offline after 400ms of silence
    await waitFor(
      () => wsMessages.some((m) => m.type === 'status' && m.deviceId === 'SIM-A' && m.data.online === false && m.data.reason === 'timeout'),
      3000
    );
  } finally {
    if (devClient) devClient.end(true);
    if (ws) ws.close();
    await srv.close();
  }
});
