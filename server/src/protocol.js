// Pure protocol validation helpers - no I/O, easy to unit test.
// Contract: docs/PROTOCOL.md

export const TOPIC_PREFIX = 'dclab/v1';
export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const PARAM_RULES = {
  kp:     { min: 0,    max: 20,  step: 0.1,  def: 2.5 },
  ki:     { min: 0,    max: 5,   step: 0.01, def: 0.12 },
  kd:     { min: 0,    max: 5,   step: 0.01, def: 0.4 },
  target: { min: -100, max: 100, step: 1,    def: 0 },
  rateHz: { min: 1,    max: 50,  step: 1,    def: 20 }
};

const TELEMETRY_TOPIC_RE = /^dclab\/v1\/([A-Za-z0-9_-]{1,32})\/telemetry$/;
const STATUS_TOPIC_RE = /^dclab\/v1\/([A-Za-z0-9_-]{1,32})\/status$/;
const ACK_TOPIC_RE = /^dclab\/v1\/([A-Za-z0-9_-]{1,32})\/params\/ack$/;
const EVENT_TOPIC_RE = /^dclab\/v1\/([A-Za-z0-9_-]{1,32})\/event$/;

export function parseTopic(topic) {
  const match = (re) => { const m = re.exec(topic); return m ? m[1] : null; };
  return {
    telemetry: match(TELEMETRY_TOPIC_RE),
    status: match(STATUS_TOPIC_RE),
    ack: match(ACK_TOPIC_RE),
    event: match(EVENT_TOPIC_RE)
  };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function inRange(value, min, max) {
  return isFiniteNumber(value) && value >= min && value <= max;
}

export function validateTelemetry(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'payload must be an object' };
  }
  if (payload.v !== 1) return { ok: false, error: 'unsupported v' };
  if (!isFiniteNumber(payload.ts) || payload.ts <= 0 || payload.ts > now + 300_000) {
    return { ok: false, error: 'invalid ts' };
  }
  if (!Number.isInteger(payload.seq) || payload.seq < 0) return { ok: false, error: 'invalid seq' };
  if (!DEVICE_ID_RE.test(payload.deviceId || '')) return { ok: false, error: 'invalid deviceId' };
  if (!['INIT', 'RUN', 'FAULT', 'IDLE'].includes(payload.state)) return { ok: false, error: 'invalid state' };
  const imu = payload.imu || {};
  const ball = payload.ball || {};
  const ctrl = payload.ctrl || {};
  for (const key of ['ax', 'ay', 'az']) {
    if (!inRange(imu[key], -20, 20)) return { ok: false, error: `imu.${key} out of range` };
  }
  for (const key of ['pitch', 'roll']) {
    if (!inRange(imu[key], -90, 90)) return { ok: false, error: `imu.${key} out of range` };
  }
  if (!inRange(ball.pos, -200, 200)) return { ok: false, error: 'ball.pos out of range' };
  if (!inRange(ball.vel, -2000, 2000)) return { ok: false, error: 'ball.vel out of range' };
  if (!Number.isInteger(ctrl.servo) || ctrl.servo < 500 || ctrl.servo > 2500) {
    return { ok: false, error: 'ctrl.servo out of range' };
  }
  for (const key of ['pwmL', 'pwmR']) {
    if (!Number.isInteger(ctrl[key]) || Math.abs(ctrl[key]) > 1000) {
      return { ok: false, error: `ctrl.${key} out of range` };
    }
  }
  if (!inRange(payload.batt, 0, 5)) return { ok: false, error: 'batt out of range' };
  return { ok: true };
}

export function validateParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, error: 'params must be an object' };
  }
  for (const [key, rule] of Object.entries(PARAM_RULES)) {
    if (!(key in params)) return { ok: false, error: `missing ${key}` };
    const value = params[key];
    if (!inRange(value, rule.min, rule.max)) return { ok: false, error: `${key} out of range` };
    const snapped = Math.round(value / rule.step) * rule.step;
    if (Math.abs(snapped - value) > 1e-6) return { ok: false, error: `${key} step mismatch` };
  }
  const extra = Object.keys(params).filter((k) => !(k in PARAM_RULES));
  if (extra.length) return { ok: false, error: `unknown params: ${extra.join(',')}` };
  return { ok: true };
}

export function validateAck(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'ack must be an object' };
  }
  if (payload.v !== 1) return { ok: false, error: 'unsupported v' };
  if (payload.ts !== undefined && (!isFiniteNumber(payload.ts) || payload.ts <= 0 || payload.ts > now + 300_000)) {
    return { ok: false, error: 'invalid ts' };
  }
  if (typeof payload.requestId !== 'string' || payload.requestId.length < 1 || payload.requestId.length > 64) {
    return { ok: false, error: 'invalid requestId' };
  }
  if (typeof payload.accepted !== 'boolean') return { ok: false, error: 'invalid accepted' };
  if (!payload.accepted && (typeof payload.reason !== 'string' || payload.reason.length < 1 || payload.reason.length > 256)) {
    return { ok: false, error: 'missing reason when rejected' };
  }
  if (payload.reason !== undefined && (typeof payload.reason !== 'string' || payload.reason.length > 256)) {
    return { ok: false, error: 'invalid reason' };
  }
  return { ok: true };
}

export function validateStatus(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'status must be an object' };
  }
  if (payload.v !== 1) return { ok: false, error: 'unsupported v' };
  if (payload.ts !== undefined && (!isFiniteNumber(payload.ts) || payload.ts <= 0 || payload.ts > now + 300_000)) {
    return { ok: false, error: 'invalid ts' };
  }
  if (typeof payload.online !== 'boolean') return { ok: false, error: 'invalid online' };
  return { ok: true };
}

export function validateEvent(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'event must be an object' };
  }
  if (payload.v !== 1) return { ok: false, error: 'unsupported v' };
  if (payload.ts !== undefined && (!isFiniteNumber(payload.ts) || payload.ts <= 0 || payload.ts > now + 300_000)) {
    return { ok: false, error: 'invalid ts' };
  }
  if (!['INFO', 'WARN', 'ERROR'].includes(payload.level)) return { ok: false, error: 'invalid level' };
  if (typeof payload.code !== 'string' || payload.code.length < 1 || payload.code.length > 64) {
    return { ok: false, error: 'invalid code' };
  }
  if (payload.msg !== undefined && payload.msg !== null && (typeof payload.msg !== 'string' || payload.msg.length > 512)) {
    return { ok: false, error: 'invalid msg' };
  }
  return { ok: true };
}
