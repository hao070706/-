import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import aedes from 'aedes';
import mqtt from 'mqtt';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  openDatabase, listDevices, listTelemetry, getLatestParams, listParamSets,
  getPreviousParamSet, getEffectiveRateHz, listEvents,
  getCounters, insertTelemetry, setDeviceOnline, resetSeqBaseline, markSeqAnomaly, markClockSkew,
  markTimedOutDevices, addEvent, addCounter, saveParamSet, ackParamSet,
  pruneTelemetry, pruneEvents, pruneParamSets
} from './db.js';
import {
  DEVICE_ID_RE, PARAM_RULES, parseTopic, validateTelemetry, validateParams, validateAck,
  validateStatus, validateEvent
} from './protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, '..', '..');

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveMqttOwnerDeviceId(clientId, username) {
  if (username && DEVICE_ID_RE.test(username)) return username;
  if (!clientId) return null;
  const trimmed = clientId.endsWith('-sim') ? clientId.slice(0, -4) : clientId;
  return DEVICE_ID_RE.test(trimmed) ? trimmed : null;
}

export async function startServer(options = {}) {
  const MQTT_PORT = options.mqttPort ?? Number(process.env.MQTT_PORT || 1883);
  const HTTP_PORT = options.httpPort ?? Number(process.env.PORT || 3000);
  const HOST = options.host ?? (process.env.HOST || '0.0.0.0');
  const OFFLINE_TIMEOUT_MS = options.offlineTimeoutMs ?? Number(process.env.OFFLINE_TIMEOUT_MS || 15000);
  const HEARTBEAT_INTERVAL_MS = options.heartbeatIntervalMs ?? 5000;
  const MAX_MQTT_PAYLOAD_BYTES = 4096;
  const API_KEY = options.apiKey ?? (process.env.API_KEY || '');
  const MQTT_TOKEN = options.mqttToken ?? (process.env.MQTT_TOKEN || '');
  const RATE_LIMIT_WINDOW_MS = options.rateLimitWindowMs ?? 60_000;
  const RATE_LIMIT_MAX = options.rateLimitMax ?? Number(process.env.RATE_LIMIT_MAX || 30);
  const CORS_ORIGINS = (options.corsOrigins ?? (process.env.CORS_ORIGINS || ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const DB_FILE = options.dbFile ?? join(ROOT, 'data', 'device-cloud.db');
  const SILENT = Boolean(options.silent);
  const log = (...args) => { if (!SILENT) console.log(...args); };

  const db = openDatabase(DB_FILE);
  pruneTelemetry(db);
  pruneEvents(db);
  pruneParamSets(db);

  const internalClientId = `cloud-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const broker = aedes();

  // MQTT 鉴权与设备 Topic 隔离
  broker.authenticate = (mqttClient, username, password, callback) => {
    if (mqttClient.id === internalClientId) {
      mqttClient.isInternal = true;
      return callback(null, true);
    }
    const token = password ? password.toString('utf8') : '';
    if (MQTT_TOKEN && !timingSafeEqualStr(token, MQTT_TOKEN)) {
      const err = new Error('MQTT authentication failed');
      err.returnCode = 4;
      return callback(err, false);
    }
    const ownerId = resolveMqttOwnerDeviceId(mqttClient.id, username);
    if (!ownerId) {
      const err = new Error('Invalid device clientId');
      err.returnCode = 2;
      return callback(err, false);
    }
    mqttClient.ownerDeviceId = ownerId;
    return callback(null, true);
  };

  broker.authorizePublish = (mqttClient, packet, callback) => {
    if (!mqttClient || mqttClient.isInternal) return callback(null);
    const t = parseTopic(packet.topic);
    const targetDevice = t.telemetry || t.status || t.ack || t.event;
    if (!targetDevice || targetDevice !== mqttClient.ownerDeviceId) {
      return callback(new Error(`Publish denied on topic ${packet.topic}`));
    }
    return callback(null);
  };

  broker.authorizeSubscribe = (mqttClient, sub, callback) => {
    if (!mqttClient || mqttClient.isInternal) return callback(null, sub);
    const allowedTopic = `dclab/v1/${mqttClient.ownerDeviceId}/params/set`;
    if (sub.topic !== allowedTopic) {
      return callback(null, null);
    }
    return callback(null, sub);
  };

  const mqttServer = net.createServer(broker.handle);
  await new Promise((resolveListen, rejectListen) => {
    mqttServer.once('error', rejectListen);
    mqttServer.listen(MQTT_PORT, HOST, () => {
      mqttServer.off('error', rejectListen);
      resolveListen();
    });
  });
  const actualMqttPort = mqttServer.address().port;
  log(`[mqtt] broker listening on ${actualMqttPort}`);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // CORS 白名单（默认允许本机 localhost / 127.0.0.1）
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const allowed = CORS_ORIGINS.length
        ? CORS_ORIGINS.includes(origin)
        : /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Api-Key');
      } else if (req.method === 'OPTIONS') {
        return res.status(403).json({ ok: false, error: 'origin not allowed' });
      }
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.use(express.static(join(ROOT, 'web')));
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set();

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({
      type: 'snapshot',
      devices: listDevices(db),
      counters: getCounters(db),
      authRequired: Boolean(API_KEY)
    }));
    ws.on('close', () => clients.delete(ws));
  });

  function broadcast(message) {
    const text = JSON.stringify(message);
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(text);
    }
  }

  function requireValidDeviceId(req, res, next) {
    if (!DEVICE_ID_RE.test(req.params.id || '')) {
      return res.status(400).json({ ok: false, error: 'invalid deviceId' });
    }
    next();
  }

  function requireApiKey(req, res, next) {
    if (!API_KEY) return next();
    const provided = req.headers['x-api-key'];
    if (typeof provided !== 'string' || !timingSafeEqualStr(provided, API_KEY)) {
      return res.status(401).json({ ok: false, error: 'unauthorized: invalid or missing X-Api-Key' });
    }
    next();
  }

  // 写接口滑动窗口限流（按 IP）
  const writeHits = new Map();
  function rateLimitWrites(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const hits = (writeHits.get(ip) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (hits.length >= RATE_LIMIT_MAX) {
      return res.status(429).json({ ok: false, error: 'too many requests' });
    }
    hits.push(now);
    writeHits.set(ip, hits);
    next();
  }

  // 缓存每台设备生效的 rateHz，用于动态限频
  const rateHzCache = new Map();
  function getDeviceRateHz(deviceId) {
    if (!rateHzCache.has(deviceId)) {
      rateHzCache.set(deviceId, getEffectiveRateHz(db, deviceId, PARAM_RULES.rateHz.def));
    }
    return rateHzCache.get(deviceId);
  }

  function publishParams(deviceId, params) {
    const requestId = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    const payload = { v: 1, ts: now, requestId, params };
    saveParamSet(db, deviceId, requestId, params, now);
    pruneParamSets(db);
    client.publish(`dclab/v1/${deviceId}/params/set`, JSON.stringify(payload), { qos: 1, retain: true });
    addEvent(db, deviceId, { level: 'INFO', code: 'PARAM_SENT', msg: requestId });
    broadcast({ type: 'params/set', deviceId, data: payload });
    return { requestId, params };
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptime: process.uptime(),
      authRequired: Boolean(API_KEY),
      counters: getCounters(db)
    });
  });

  app.get('/api/devices', (_req, res) => {
    res.json(listDevices(db));
  });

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

  app.get('/api/devices/:id/params/history', requireValidDeviceId, (req, res) => {
    const limit = Number(req.query.limit || 10);
    const rows = listParamSets(db, req.params.id, limit).map((row) => ({
      ...row,
      params: row.paramsJson ? JSON.parse(row.paramsJson) : null
    }));
    res.json(rows);
  });

  app.get('/api/devices/:id/events', requireValidDeviceId, (req, res) => {
    const limit = Number(req.query.limit || 50);
    res.json(listEvents(db, req.params.id, limit));
  });

  app.post('/api/devices/:id/params', requireValidDeviceId, requireApiKey, rateLimitWrites, (req, res) => {
    const deviceId = req.params.id;
    const params = req.body?.params ?? req.body;
    const check = validateParams(params);
    if (!check.ok) {
      addEvent(db, deviceId, { level: 'WARN', code: 'PARAM_REJECTED', msg: check.error });
      return res.status(400).json({ ok: false, error: check.error });
    }
    const result = publishParams(deviceId, params);
    res.json({ ok: true, ...result });
  });

  app.post('/api/devices/:id/params/rollback', requireValidDeviceId, requireApiKey, rateLimitWrites, (req, res) => {
    const deviceId = req.params.id;
    const prev = getPreviousParamSet(db, deviceId);
    if (!prev?.paramsJson) {
      return res.status(404).json({ ok: false, error: 'no previous parameter set to rollback' });
    }
    const params = JSON.parse(prev.paramsJson);
    const check = validateParams(params);
    if (!check.ok) {
      return res.status(400).json({ ok: false, error: check.error });
    }
    const result = publishParams(deviceId, params);
    res.json({ ok: true, rolledBackFrom: prev.requestId, ...result });
  });

  const client = mqtt.connect(`mqtt://127.0.0.1:${actualMqttPort}`, {
    clientId: internalClientId,
    reconnectPeriod: 1000,
    clean: true
  });

  await new Promise((resolveConn, rejectConn) => {
    client.once('connect', () => {
      const topics = [
        'dclab/v1/+/telemetry',
        'dclab/v1/+/status',
        'dclab/v1/+/params/ack',
        'dclab/v1/+/event'
      ];
      client.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          rejectConn(err);
        } else {
          log('[mqtt] subscribed', topics.join(', '));
          resolveConn();
        }
      });
    });
    client.once('error', rejectConn);
  });

  client.on('error', (err) => {
    if (!SILENT) console.error('[mqtt] client error', err.message);
  });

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
      // 按设备生效 rateHz 动态计算最小上报间隔（仅针对本会话内已有上一帧遥测时限频，避免上线 status 误伤首帧）
      const effectiveRateHz = getDeviceRateHz(t.telemetry);
      const minIntervalMs = Math.max(15, Math.floor((1000 / effectiveRateHz) * 0.7));
      if (state?.lastSeq != null && state?.lastRecv != null && now - state.lastRecv < minIntervalMs) {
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
      if (payload.accepted && typeof payload.applied?.rateHz === 'number') {
        rateHzCache.set(t.ack, payload.applied.rateHz);
      }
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
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(HTTP_PORT, HOST, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const actualHttpPort = server.address().port;
  log(`[http] api on http://localhost:${actualHttpPort}`);
  log(`[ws]   dashboard stream on ws://localhost:${actualHttpPort}/ws`);
  log(`[db]   ${DB_FILE}`);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    await new Promise((r) => client.end(true, {}, r));
    for (const ws of clients) ws.close();
    await new Promise((r) => wss.close(() => r()));
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    await new Promise((r) => mqttServer.close(() => r()));
    await new Promise((r) => broker.close(() => r()));
    try { db.close(); } catch { /* ignore */ }
  }

  return {
    app, db, broker, server, mqttServer, wss,
    httpPort: actualHttpPort,
    mqttPort: actualMqttPort,
    close
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const instance = await startServer();
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[sys] received ${signal}, shutting down...`);
    await instance.close();
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
