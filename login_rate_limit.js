"use strict";

const { createHash } = require("node:crypto");
const { isIP } = require("node:net");
const { HttpsError } = require("firebase-functions/v2/https");
const { Timestamp } = require("firebase-admin/firestore");

const WINDOW_MS = 15 * 60 * 1000;
const COLLECTION = "loginRateLimits";
const LIMITS = {
  student: { account: 5, device: 20, schoolNetwork: 300, network: 1200 },
  teacher: { account: 4, device: 12, schoolNetwork: 90, network: 240 },
};

function refFor(db, dimensions) {
  // Never use raw account IDs, UID, or IP as a document name or value.
  const id = createHash("sha256").update(JSON.stringify(dimensions)).digest("hex");
  return db.collection(COLLECTION).doc(id);
}

function boundedLabel(value) {
  return typeof value === "string" ? value.trim().slice(0, 160) : "";
}

function addressGroup(value) {
  if (typeof value !== "string") return "";
  const address = value.trim().replace(/^::ffff:/i, "");
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return "";
  // URL serialization normalizes equivalent IPv6 spellings.
  const compact = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head, tail] = compact.split("::");
  const first = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  const parts = tail == null ? first
    : [...first, ...Array(8 - first.length - last.length).fill("0"), ...last];
  return parts.slice(0, 4).join(":") + "/64";
}

async function take(db, slots, now) {
  return db.runTransaction(async (tx) => {
    const snapshots = await tx.getAll(...slots.map(([ref]) => ref));
    const reserved = snapshots.map((snap, i) => {
      const [ref, cap] = slots[i];
      const data = snap.data();
      const started = data?.startedAtMs ?? 0;
      const blockUntil = data?.blockUntilMs ?? 0;
      if (blockUntil > now) {
        throw new HttpsError("resource-exhausted",
          "ログインを一時停止しました。15分ほど待ってからもう一度お試しください。");
      }
      const sameWindow = started <= now && started > now - WINDOW_MS && blockUntil === 0;
      const count = (sameWindow ? data.count : 0) + 1;
      return { ref, startedAtMs: sameWindow ? started : now, count,
        blockUntilMs: count >= cap ? now + WINDOW_MS : 0 };
    });
    for (const { ref, ...value } of reserved) {
      tx.set(ref, { ...value, expiresAt: Timestamp.fromMillis(now + 24 * 60 * 60 * 1000) });
    }
    return reserved;
  });
}

async function clearAccount(db, reservation) {
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(reservation.ref);
    const data = doc.data();
    // Don't clear a newer attempt/window on a concurrent request.
    if (data?.startedAtMs === reservation.startedAtMs && data.count === reservation.count) {
      tx.delete(reservation.ref);
    }
  });
}

async function runLoginGate({ db, role, req, authenticate, now = Date.now }) {
  if (process.env.LOGIN_APP_CHECK_REQUIRED === "true" && !req.app) {
    throw new HttpsError("failed-precondition", "最新版のアプリからログインしてください。");
  }
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "ログインが必要です。");
  const limits = LIMITS[role];
  if (!limits) throw new TypeError("Unexpected login role");
  const slots = [[refFor(db, [role, "device", uid]), limits.device]];
  const ip = addressGroup(req.rawRequest?.ip);
  if (ip) {
    const school = boundedLabel(req.data?.schoolCode ?? req.data?.schoolId);
    slots.push([refFor(db, [role, "schoolNetwork", school, ip]), limits.schoolNetwork]);
    slots.push([refFor(db, [role, "network", ip]), limits.network]);
  }
  // Reserve atomically before expensive password work, including parallel calls.
  await take(db, slots, now());
  let account;
  const result = await authenticate({
    onAccountAttempt: async (schoolId, loginId) => {
      [account] = await take(db, [
        [refFor(db, [role, "account", schoolId, loginId]), limits.account],
      ], now());
    },
  });
  if (account) {
    // A bookkeeping outage after the authenticated session was issued should
    // not convert that successful login into a client error.
    await clearAccount(db, account).catch(() => {});
  }
  return result;
}

function isAcceptableTeacherPassword(password, ids) {
  if (typeof password !== "string" || [...password.trim()].length < 12) return false;
  const normal = value => String(value ?? "").normalize("NFKC").trim().toLocaleLowerCase("en-US");
  return !ids.some(id => normal(id) && normal(id) === normal(password));
}

module.exports = { runLoginGate, isAcceptableTeacherPassword, WINDOW_MS };
