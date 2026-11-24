const crypto = require('node:crypto');
const { initializeApp, applicationDefault, cert, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { client } = require('./redisClient');

const ENABLED = process.env.FIRESTORE_SYNC_ENABLED === 'true';
const SOURCE_EPOCH = process.env.FIRESTORE_SOURCE_EPOCH || 'redis-session-app-v1';
const POLL_MS = positiveIntegerEnv('FIRESTORE_SYNC_POLL_MS', 1000);
const BATCH_SIZE = Math.min(500, positiveIntegerEnv('FIRESTORE_SYNC_BATCH_SIZE', 50));
const SOURCES = ['audit:auth:global', 'security:alerts:events'];
const TYPE_MAP = {
  LOGIN_SUCCESS: 'login_success', LOGIN_FAILED: 'login_failed', LOGIN_LOCKED: 'login_locked',
  LOGOUT: 'logout', SESSION_REVOKED: 'session_revoked', LOGOUT_ALL: 'logout_all',
  SESSION_AUTO_REVOKED: 'session_auto_revoked', ADMIN_SESSION_REVOKED: 'admin_session_revoked',
  ADMIN_LOGOUT_ALL: 'admin_logout_all',
};

let db = null;
let workerPromise = null;
let stopping = false;
let wakeTimer = null;

function positiveIntegerEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function initialize() {
  if (!ENABLED) return false;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(SOURCE_EPOCH)) {
    throw new Error('FIRESTORE_SOURCE_EPOCH must contain only letters, numbers, underscores, or hyphens (max 80 chars)');
  }
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
  const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const options = { projectId };
  if (serviceAccountPath) options.credential = cert(serviceAccountPath);
  else options.credential = applicationDefault();
  const app = getApps()[0] || initializeApp(options);
  db = getFirestore(app);
  console.log(`[Firestore] Durable sync enabled for ${projectId || 'ADC project'}`);
  return true;
}

function ensureDb() {
  if (!db) return null;
  return db;
}

async function saveUserProfile(user) {
  const firestore = ensureDb();
  if (!firestore || !user?.userId) return false;
  const userId = String(user.userId);
  const now = Timestamp.now();
  const profile = {
    user_id: userId,
    username: String(user.username || '').slice(0, 64) || null,
    display_name: String(user.displayName || user.username || '').slice(0, 120),
    email: String(user.email || '').slice(0, 254) || null,
    email_verified: Boolean(user.emailVerified),
    avatar_url: String(user.avatarUrl || '').slice(0, 2048) || null,
    status: String(user.status || 'active').slice(0, 24),
    role: String(user.role || 'USER').slice(0, 24),
    auth_provider: 'internal',
    auth_subject: userId,
    updated_at: now,
    schema_version: 1,
  };
  // Explicit field allowlist: passwordHash and all live session identifiers stay in Redis.
  const userRef = firestore.collection('users').doc(userId);
  await firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(userRef);
    const existingStatus = existing.get('status');
    transaction.set(userRef, {
      ...profile,
      created_at: existing.get('created_at') || (user.createdAt ? Timestamp.fromDate(new Date(user.createdAt)) : now),
      status_changed_at: !existing.exists || existingStatus !== profile.status
        ? now : existing.get('status_changed_at') || now,
    }, { merge: true });
  });
  return true;
}

function compareStreamIds(a, b) {
  const [ams, aseq] = String(a).split('-').map((part) => BigInt(part));
  const [bms, bseq] = String(b).split('-').map((part) => BigInt(part));
  if (ams !== bms) return ams < bms ? -1 : 1;
  return aseq === bseq ? 0 : aseq < bseq ? -1 : 1;
}

function sourceId(source) {
  return crypto.createHash('sha256').update(`${SOURCE_EPOCH}:${source}`).digest('hex');
}

function stableEvent(source, streamId, fields) {
  const occurredMs = Number(fields.occurredAtMs);
  if (!Number.isSafeInteger(occurredMs) || occurredMs < 0) {
    throw new Error(`Invalid occurredAtMs in ${source}/${streamId}`);
  }
  const isSecurity = source === 'security:alerts:events';
  const rawType = String(fields.eventType || (isSecurity ? 'SECURITY_EVENT' : 'UNKNOWN'));
  const eventType = isSecurity ? rawType.toLowerCase() : (TYPE_MAP[rawType] || rawType.toLowerCase());
  const userId = isSecurity ? String(fields.userId || '') : String(fields.targetUserId || fields.actorUserId || '');
  return {
    occurredMs,
    userId: userId || null,
    eventType,
    isSecurity,
    result: isSecurity ? 'recorded' : String(fields.result || '').toLowerCase() || 'unknown',
  };
}

async function applyEvent(source, entry) {
  const firestore = ensureDb();
  const fields = entry.message || {};
  const event = stableEvent(source, entry.id, fields);
  const checkpointRef = firestore.collection('auth_sync_checkpoints').doc(sourceId(source));
  const systemRef = firestore.collection('system_auth_stats').doc('total');
  const userRef = event.userId ? firestore.collection('user_auth_stats').doc(event.userId) : null;

  await firestore.runTransaction(async (transaction) => {
    const [checkpointSnap, systemSnap, userSnap] = await Promise.all([
      transaction.get(checkpointRef), transaction.get(systemRef),
      userRef ? transaction.get(userRef) : Promise.resolve(null),
    ]);
    const previousId = checkpointSnap.get('last_stream_id') || '0-0';
    if (compareStreamIds(entry.id, previousId) <= 0) return;

    const system = systemSnap.data() || {};
    const userStats = userSnap?.data() || {};
    const occurredAt = Timestamp.fromMillis(event.occurredMs);
    const systemPatch = { updated_at: FieldValue.serverTimestamp(), schema_version: 1 };
    const systemLastMs = Number(system.last_activity_at_ms || 0);
    if (event.occurredMs >= systemLastMs) {
      systemPatch.last_activity_at = occurredAt;
      systemPatch.last_activity_at_ms = event.occurredMs;
      systemPatch.last_activity_type = event.eventType;
      systemPatch.last_activity_result = event.result;
    }
    const userPatch = event.userId ? {
      user_id: event.userId, updated_at: FieldValue.serverTimestamp(), schema_version: 1,
    } : null;
    const userLastMs = Number(userStats.last_activity_at_ms || 0);
    if (userPatch && event.occurredMs >= userLastMs) {
      userPatch.last_activity_at = occurredAt;
      userPatch.last_activity_at_ms = event.occurredMs;
      userPatch.last_activity_type = event.eventType;
      userPatch.last_activity_result = event.result;
    }

    if (!event.isSecurity && event.eventType === 'login_success') {
      systemPatch.login_success_total = Number(system.login_success_total || 0) + 1;
      if (!system.counting_started_at) systemPatch.counting_started_at = occurredAt;
      if (!system.last_login_at || system.last_login_at.toMillis() < event.occurredMs) systemPatch.last_login_at = occurredAt;
      if (userPatch) {
        userPatch.login_success_total = Number(userStats.login_success_total || 0) + 1;
        if (!userStats.counting_started_at) userPatch.counting_started_at = occurredAt;
        if (!userStats.last_login_at || userStats.last_login_at.toMillis() < event.occurredMs) userPatch.last_login_at = occurredAt;
      }
    } else if (!event.isSecurity && event.eventType === 'login_failed') {
      systemPatch.login_failed_total = Number(system.login_failed_total || 0) + 1;
      if (!event.userId) systemPatch.login_failed_unknown_total = Number(system.login_failed_unknown_total || 0) + 1;
      else if (userPatch) {
        userPatch.login_failed_total = Number(userStats.login_failed_total || 0) + 1;
        if (!userStats.counting_started_at) userPatch.counting_started_at = occurredAt;
        if (!userStats.last_failed_login_at || userStats.last_failed_login_at.toMillis() < event.occurredMs) userPatch.last_failed_login_at = occurredAt;
      }
    }

    transaction.set(systemRef, systemPatch, { merge: true });
    if (userRef && userPatch) transaction.set(userRef, userPatch, { merge: true });
    transaction.set(checkpointRef, {
      source_epoch: SOURCE_EPOCH, source_stream_key: source, last_stream_id: entry.id,
      updated_at: FieldValue.serverTimestamp(), schema_version: 1,
    }, { merge: true });
  });
}

async function syncSource(source) {
  const firestore = ensureDb();
  const checkpoint = await firestore.collection('auth_sync_checkpoints').doc(sourceId(source)).get();
  let cursor = checkpoint.get('last_stream_id') || '0-0';
  const keyType = await client.type(source);
  if (keyType === 'none') return 0;
  if (keyType !== 'stream') throw new Error(`Expected Redis Stream at ${source}; found ${keyType}`);
  let processed = 0;
  while (!stopping && processed < BATCH_SIZE) {
    const entries = await client.xRange(source, `(${cursor}`, '+', { COUNT: Math.min(25, BATCH_SIZE - processed) });
    if (!entries.length) break;
    for (const entry of entries) {
      await applyEvent(source, entry);
      cursor = entry.id;
      processed += 1;
    }
  }
  return processed;
}

async function syncExistingUserProfiles() {
  let cursor = '0';
  let count = 0;
  do {
    const result = await client.scan(cursor, { MATCH: 'user:*', COUNT: 100 });
    cursor = String(result.cursor);
    for (const key of result.keys) {
      const match = /^user:([^:]+)$/.exec(key);
      if (!match || await client.type(key) !== 'hash') continue;
      const data = await client.hGetAll(key);
      if (!data.username) continue;
      await saveUserProfile({
        userId: match[1], username: data.username, role: data.role,
        email: data.email, status: data.status,
      });
      count += 1;
    }
  } while (cursor !== '0' && !stopping);
  console.log(`[Firestore] Synced ${count} Redis user profiles`);
}

function wait(ms) {
  return new Promise((resolve) => {
    wakeTimer = setTimeout(resolve, ms);
    wakeTimer.unref?.();
  });
}

async function runWorker() {
  try { await syncExistingUserProfiles(); }
  catch (error) { console.error('[Firestore sync] Could not sync existing user profiles; will continue with stream events:', error.message); }
  while (!stopping) {
    let didWork = 0;
    try {
      for (const source of SOURCES) didWork += await syncSource(source);
    } catch (error) {
      console.error('[Firestore sync] Batch failed; will retry from the last committed checkpoint:', error.message);
    }
    if (!stopping && didWork === 0) await wait(POLL_MS);
  }
}

function startWorker() {
  if (!ENABLED || !db || workerPromise) return;
  stopping = false;
  workerPromise = runWorker().finally(() => { workerPromise = null; });
}

async function stopWorker() {
  stopping = true;
  if (wakeTimer) clearTimeout(wakeTimer);
  if (workerPromise) await workerPromise;
  workerPromise = null;
}

module.exports = { ENABLED, initialize, saveUserProfile, startWorker, stopWorker };
