import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import aedes from 'aedes';
import mqtt from 'mqtt';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  openDatabase, listDevices, listTelemetry, getLatestParams, listEvents,
  getCounters, insertTelemetry, setDeviceOnline, resetSeqBaseline, markSeqAnomaly, markClockSkew,
  markTimedOutDevices, addEvent, addCounter, saveParamSet, ackParamSet,
  pruneTelemetry, pruneEvents, pruneParamSets
} from './db.js';
import {
  DEVICE_ID_RE, parseTopic, validateTelemetry, validateParams, validateAck,
  validateStatus, validateEvent
} from './protocol.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const MQTT_PORT = Number(process.env.MQTT_PORT || 1883);
const HTTP_PORT = Number(process.env.PORT || 3000);
const OFFLINE_TIMEOUT_MS = Number(process.env.OFFLINE_TIMEOUT_MS || 15000);
const MAX_MQTT_PAYLOAD_BYTES = 4096;
const DB_FILE = join(ROOT, 'data', 'device-cloud.db');

const db = openDatabase(DB_FILE);
pruneTelemetry(db);
pruneEvents(db);
pruneParamSets(db);
const broker = aedes();
const mqttServer = net.createServer(broker.handle);
mqttServer.listen(MQTT_PORT, () => console.log(`[mqtt] broker listening on ${MQTT_PORT}`));

const app = express();
app.use(express.json({ limit: '16kb' }));
app.use(express.static(join(ROOT, 'web')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const clients = new Set();

wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({
    type: 'snapshot',
    devices: listDevices(db),
    counters: getCounters(db)
  }));
  ws.on('close', () => clients.delete(ws));
});

function broadcast(message) {
  const text = JSON.stringify(message);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(text);
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime(), counters: getCounters(db) });
});

app.get('/api/devices', (_req, res) => {
  res.json(listDevices(db));
});

function requireValidDeviceId(req, res, next) {
  if (!DEVICE_ID_RE.test(req.params.id || '')) {
    return res.status(400).json({ ok: false, error: 'invalid deviceId' });
  }
  next();
}

app.get('/api/devices/:id/telemetry', requireValidDeviceId, (req, res) => {
  const limit = Number(req.query.limit || 100);
  res.json(listTelemetry(db, req.params.id, limit));
});

app.get('/api/devices/:id/params', requireValidDeviceId, (req, res) => {
  const row = getLatestParams(db, req.params.id);
  if (!row) return res.json(null);
  res.json({
    ...row,
    params: row.paramsJson ? JSON.parse(row.paramsJson) : null
  });
});

app.get('/api/devices/:id/events', requireValidDeviceId, (req, res) => {
  const limit = Number(req.query.limit || 50);
  res.json(listEvents(db, req.params.id, limit));
});

app.post('/api/devices/:id/params', requireValidDeviceId, (req, res) => {
  const deviceId = req.params.id;
  const check = validateParams(req.body?.params ?? req.body);
  if (!check.ok) {
    addEvent(db, deviceId, { level: 'WARN', code: 'PARAM_REJECTED', msg: check.error });
    return res.status(400).json({ ok: false, error: check.error });
  }
  const requestId = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const params = req.body?.params ?? req.body;
  const now = Date.now();
  const payload = { v: 1, ts: now, requestId, params };
  saveParamSet(db, deviceId, requestId, params, now);
  pruneParamSets(db);
  client.publish(`dclab/v1/${deviceId}/params/set`, JSON.stringify(payload), { qos: 1, retain: true });
  addEvent(db, deviceId, { level: 'INFO', code: 'PARAM_SENT', msg: requestId });
  broadcast({ type: 'params/set', deviceId, data: payload });
  res.json({ ok: true, requestId, params });
});

const client = mqtt.connect(`mqtt://127.0.0.1:${MQTT_PORT}`, {
  clientId: `cloud-${process.pid}`,
  reconnectPeriod: 1000,
  clean: true
});

client.on('connect', () => {
  const topics = [
    'dclab/v1/+/telemetry',
    'dclab/v1/+/status',
    'dclab/v1/+/params/ack',
    'dclab/v1/+/event'
  ];
  client.subscribe(topics, { qos: 1 }, (err) => {
    if (err) console.error('[mqtt] subscribe failed', err);
    else console.log('[mqtt] subscribed', topics.join(', '));
  });
});

client.on('error', (err) => console.error('[mqtt] client error', err.message));

let telemetrySincePrune = 0;
let eventsSincePrune = 0;

function bumpCounter(name) {
  addCounter(db, name);
  broadcast({ type: 'counters', counters: getCounters(db) });
}

function recordEvent(deviceId, payload) {
  addEvent(db, deviceId, payload);
  eventsSincePrune += 1;
  if (eventsSincePrune >= 100) {
    eventsSincePrune = 0;
    pruneEvents(db);
  }
}

client.on('message', (topic, raw) => {
  const t = parseTopic(topic);
  if (!t.telemetry && !t.status && !t.ack && !t.event) {
    bumpCounter('invalid');
    return;
  }
  if (raw.length > MAX_MQTT_PAYLOAD_BYTES) {
    bumpCounter('invalid');
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    bumpCounter('invalid');
    return;
  }

  const now = Date.now();

  if (t.telemetry) {
    const check = validateTelemetry(payload, now);
    if (!check.ok || payload.deviceId !== t.telemetry) {
      bumpCounter('invalid');
      recordEvent(t.telemetry, { level: 'WARN', code: 'TELEMETRY_INVALID', msg: check.error || 'deviceId mismatch' });
      return;
    }
    if (Math.abs(now - payload.ts) > 60000) markClockSkew(db, t.telemetry);
    const state = db.prepare('SELECT last_seq AS lastSeq, last_recv AS lastRecv FROM device_state WHERE device_id = ?')
      .get(t.telemetry);
    if (state?.lastSeq != null && payload.seq <= state.lastSeq) {
      markSeqAnomaly(db, t.telemetry);
      bumpCounter('rate_dropped');
      broadcast({ type: 'devices', devices: listDevices(db) });
      return;
    }
    if (state?.lastRecv != null && now - state.lastRecv < 20) {
      bumpCounter('rate_dropped');
      return;
    }
    insertTelemetry(db, t.telemetry, payload, now);
    telemetrySincePrune += 1;
    if (telemetrySincePrune >= 100) {
      telemetrySincePrune = 0;
      pruneTelemetry(db);
    }
    broadcast({ type: 'telemetry', deviceId: t.telemetry, data: payload });
    return;
  }

  if (t.status) {
    const check = validateStatus(payload, now);
    if (!check.ok) { bumpCounter('invalid'); return; }
    setDeviceOnline(db, t.status, payload.online, now);
    // 上线即新会话：模拟器/真机重启后 seq 会从 1 重新计数，重置基线避免误判为回退
    if (payload.online) resetSeqBaseline(db, t.status);
    broadcast({ type: 'status', deviceId: t.status, data: payload, devices: listDevices(db) });
    return;
  }

  if (t.ack) {
    const check = validateAck(payload, now);
    if (!check.ok) { bumpCounter('invalid'); return; }
    ackParamSet(db, payload.requestId, payload.accepted, payload.reason, now);
    broadcast({ type: 'params/ack', deviceId: t.ack, data: payload });
    return;
  }

  if (t.event) {
    const check = validateEvent(payload, now);
    if (!check.ok) { bumpCounter('invalid'); return; }
    recordEvent(t.event, payload);
    broadcast({ type: 'event', deviceId: t.event, data: payload });
  }
});

const heartbeatTimer = setInterval(() => {
  const now = Date.now();
  const timedOut = markTimedOutDevices(db, now, OFFLINE_TIMEOUT_MS);
  if (timedOut.length) {
    const devices = listDevices(db);
    for (const deviceId of timedOut) {
      broadcast({
        type: 'status',
        deviceId,
        data: { v: 1, online: false, ts: now, reason: 'timeout' },
        devices
      });
    }
  }
}, 5000);
heartbeatTimer.unref();

server.listen(HTTP_PORT, () => {
  console.log(`[http] api on http://localhost:${HTTP_PORT}`);
  console.log(`[ws]   dashboard stream on ws://localhost:${HTTP_PORT}/ws`);
  console.log(`[db]   ${DB_FILE}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[sys] received ${signal}, shutting down...`);
  clearInterval(heartbeatTimer);
  client.end(true);
  for (const ws of clients) ws.close();
  wss.close();
  server.close();
  mqttServer.close();
  broker.close(() => {
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
