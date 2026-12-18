import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDatabase(file) {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  if (file !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS telemetry (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id   TEXT NOT NULL,
      ts          INTEGER NOT NULL,
      seq         INTEGER NOT NULL,
      recv_at     INTEGER NOT NULL,
      state       TEXT,
      pitch       REAL,
      roll        REAL,
      ball_pos    REAL,
      ball_vel    REAL,
      servo       INTEGER,
      batt        REAL,
      payload     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_device_ts
      ON telemetry(device_id, ts DESC);

    CREATE TABLE IF NOT EXISTS device_state (
      device_id   TEXT PRIMARY KEY,
      online      INTEGER NOT NULL DEFAULT 0,
      last_ts     INTEGER,
      last_seq    INTEGER,
      last_recv   INTEGER,
      rx_count    INTEGER NOT NULL DEFAULT 0,
      seq_anomaly INTEGER NOT NULL DEFAULT 0,
      clock_skew  INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS param_sets (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id   TEXT NOT NULL,
      request_id  TEXT NOT NULL UNIQUE,
      params_json TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      ack_at      INTEGER,
      accepted    INTEGER,
      reason      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_param_sets_device
      ON param_sets(device_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id   TEXT NOT NULL,
      ts          INTEGER NOT NULL,
      recv_at     INTEGER NOT NULL,
      level       TEXT NOT NULL,
      code        TEXT NOT NULL,
      msg         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_device
      ON events(device_id, ts DESC);

    CREATE TABLE IF NOT EXISTS counters (
      name  TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO counters(name, value) VALUES ('rate_dropped', 0);
    INSERT OR IGNORE INTO counters(name, value) VALUES ('invalid', 0);
  `);

  return db;
}

export function upsertDevice(db, deviceId) {
  db.prepare('INSERT OR IGNORE INTO device_state(device_id) VALUES (?)').run(deviceId);
}

export function insertTelemetry(db, deviceId, payload, recvAt) {
  db.exec('BEGIN');
  try {
    upsertDevice(db, deviceId);
    db.prepare(`
      INSERT INTO telemetry
        (device_id, ts, seq, recv_at, state, pitch, roll, ball_pos, ball_vel, servo, batt, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      deviceId,
      payload.ts,
      payload.seq,
      recvAt,
      payload.state,
      payload.imu?.pitch ?? null,
      payload.imu?.roll ?? null,
      payload.ball?.pos ?? null,
      payload.ball?.vel ?? null,
      payload.ctrl?.servo ?? null,
      payload.batt ?? null,
      JSON.stringify(payload)
    );
    db.prepare(`
      UPDATE device_state
         SET online = 1,
             last_ts = ?,
             last_seq = ?,
             last_recv = ?,
             rx_count = rx_count + 1
       WHERE device_id = ?
    `).run(payload.ts, payload.seq, recvAt, deviceId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setDeviceOnline(db, deviceId, online, recvAt) {
  upsertDevice(db, deviceId);
  db.prepare('UPDATE device_state SET online = ?, last_recv = ? WHERE device_id = ?')
    .run(online ? 1 : 0, recvAt, deviceId);
}

// 设备上线代表新会话开始，seq 从初值重启，清掉上一会话的对比基线
export function resetSeqBaseline(db, deviceId) {
  upsertDevice(db, deviceId);
  db.prepare('UPDATE device_state SET last_seq = NULL, last_ts = NULL WHERE device_id = ?')
    .run(deviceId);
}

export function markSeqAnomaly(db, deviceId) {
  upsertDevice(db, deviceId);
  db.prepare('UPDATE device_state SET seq_anomaly = seq_anomaly + 1 WHERE device_id = ?').run(deviceId);
}

export function markClockSkew(db, deviceId) {
  upsertDevice(db, deviceId);
  db.prepare('UPDATE device_state SET clock_skew = clock_skew + 1 WHERE device_id = ?').run(deviceId);
}

export function addEvent(db, deviceId, payload) {
  upsertDevice(db, deviceId);
  db.prepare(`
    INSERT INTO events(device_id, ts, recv_at, level, code, msg)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(deviceId, payload.ts ?? Date.now(), Date.now(), payload.level, payload.code, payload.msg ?? null);
}

export function addCounter(db, name, delta = 1) {
  db.prepare('UPDATE counters SET value = value + ? WHERE name = ?').run(delta, name);
}

export function saveParamSet(db, deviceId, requestId, params, createdAt) {
  db.prepare(`
    INSERT INTO param_sets(device_id, request_id, params_json, created_at)
    VALUES (?, ?, ?, ?)
  `).run(deviceId, requestId, JSON.stringify(params), createdAt);
}

export function ackParamSet(db, requestId, accepted, reason, ackAt) {
  db.prepare(`
    UPDATE param_sets SET ack_at = ?, accepted = ?, reason = ? WHERE request_id = ?
  `).run(ackAt, accepted ? 1 : 0, reason ?? null, requestId);
}

export function listDevices(db) {
  return db.prepare(`
    SELECT device_id AS deviceId, online, last_ts AS lastTs, last_seq AS lastSeq,
           last_recv AS lastRecv, rx_count AS rxCount,
           seq_anomaly AS seqAnomaly, clock_skew AS clockSkew
      FROM device_state ORDER BY device_id
  `).all();
}

export function listTelemetry(db, deviceId, limit = 100) {
  return db.prepare(`
    SELECT ts, seq, recv_at AS recvAt, state, pitch, roll, ball_pos AS ballPos,
           ball_vel AS ballVel, servo, batt
      FROM telemetry WHERE device_id = ? ORDER BY id DESC LIMIT ?
  `).all(deviceId, Math.min(Math.max(limit, 1), 1000));
}

export function getLatestParams(db, deviceId) {
  return db.prepare(`
    SELECT request_id AS requestId, params_json AS paramsJson, created_at AS createdAt,
           ack_at AS ackAt, accepted, reason
      FROM param_sets WHERE device_id = ? ORDER BY id DESC LIMIT 1
  `).get(deviceId) ?? null;
}

export function listParamSets(db, deviceId, limit = 10) {
  return db.prepare(`
    SELECT request_id AS requestId, params_json AS paramsJson, created_at AS createdAt,
           ack_at AS ackAt, accepted, reason
      FROM param_sets WHERE device_id = ? ORDER BY id DESC LIMIT ?
  `).all(deviceId, Math.min(Math.max(limit, 1), 50));
}

export function getPreviousParamSet(db, deviceId) {
  return db.prepare(`
    SELECT request_id AS requestId, params_json AS paramsJson, created_at AS createdAt,
           ack_at AS ackAt, accepted, reason
      FROM param_sets WHERE device_id = ? ORDER BY id DESC LIMIT 1 OFFSET 1
  `).get(deviceId) ?? null;
}

export function getEffectiveRateHz(db, deviceId, fallback = 20) {
  const row = db.prepare(`
    SELECT params_json AS paramsJson
      FROM param_sets
     WHERE device_id = ? AND accepted = 1
     ORDER BY id DESC LIMIT 1
  `).get(deviceId);
  if (!row?.paramsJson) return fallback;
  try {
    const parsed = JSON.parse(row.paramsJson);
    if (typeof parsed.rateHz === 'number' && parsed.rateHz >= 1 && parsed.rateHz <= 50) {
      return parsed.rateHz;
    }
  } catch { /* ignore */ }
  return fallback;
}

export function listEvents(db, deviceId, limit = 50) {
  return db.prepare(`
    SELECT ts, recv_at AS recvAt, level, code, msg
      FROM events WHERE device_id = ? ORDER BY id DESC LIMIT ?
  `).all(deviceId, Math.min(Math.max(limit, 1), 500));
}

export function markTimedOutDevices(db, now, timeoutMs = 15000) {
  const cutoff = now - timeoutMs;
  const stale = db.prepare(`
    SELECT device_id AS deviceId
      FROM device_state
     WHERE online = 1 AND (last_recv IS NULL OR last_recv < ?)
  `).all(cutoff);
  if (stale.length) {
    db.prepare(`
      UPDATE device_state
         SET online = 0
       WHERE online = 1 AND (last_recv IS NULL OR last_recv < ?)
    `).run(cutoff);
  }
  return stale.map((r) => r.deviceId);
}

export function getCounters(db) {
  return Object.fromEntries(db.prepare('SELECT name, value FROM counters').all().map((r) => [r.name, r.value]));
}

export function pruneTelemetry(db, keep = 20000) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM telemetry').get().n;
  if (total > keep) {
    db.prepare('DELETE FROM telemetry WHERE id IN (SELECT id FROM telemetry ORDER BY id DESC LIMIT -1 OFFSET ?)')
      .run(keep);
  }
}

export function pruneEvents(db, keep = 5000) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  if (total > keep) {
    db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id DESC LIMIT -1 OFFSET ?)')
      .run(keep);
  }
}

export function pruneParamSets(db, keep = 200) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM param_sets').get().n;
  if (total > keep) {
    db.prepare('DELETE FROM param_sets WHERE id IN (SELECT id FROM param_sets ORDER BY id DESC LIMIT -1 OFFSET ?)')
      .run(keep);
  }
}
