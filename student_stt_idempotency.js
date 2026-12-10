"use strict";

const crypto = require("node:crypto");

const COLLECTION = "serverWhisperTranscriptionJobs";
const PROCESSING_LEASE_MS = 10 * 60 * 1000;
const COMPLETED_CACHE_MS = 24 * 60 * 60 * 1000;
const PERMANENT_FAILURE_CACHE_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 500;

class SttJobError extends Error {
  constructor({ code, kind, message, retryable, cause }) {
    super(message);
    this.name = "SttJobError";
    this.code = code;
    this.kind = kind;
    this.retryable = retryable;
    this.cause = cause;
  }
}

function normalizeRecordingId(value, storagePath) {
  const supplied = String(value || "").trim();
  if (supplied) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(supplied)) {
      throw new SttJobError({
        code: "invalid-argument",
        kind: "invalid_recording_id",
        message: "録音識別子が不正です。",
        retryable: false,
      });
    }
    return supplied;
  }
  return `legacy_${crypto.createHash("sha256").update(storagePath).digest("hex")}`;
}

function buildJobId(authUid, recordingId) {
  return crypto
    .createHash("sha256")
    .update(`${authUid}\0${recordingId}`)
    .digest("hex");
}

function classifySttError(error) {
  if (error instanceof SttJobError) return error;

  const status = Number(error?.status || error?.statusCode || 0);
  const raw = [
    error?.code,
    error?.message,
    error?.responseBody,
    error?.cause?.message,
  ].filter(Boolean).join(" ").toLowerCase();

  if (raw.includes("insufficient_quota") ||
      raw.includes("billing_hard_limit") ||
      raw.includes("quota exceeded")) {
    return new SttJobError({
      code: "resource-exhausted",
      kind: "quota",
      message: "音声解析の利用枠を確認できません。先生に連絡してください。",
      retryable: false,
      cause: error,
    });
  }
  if (status === 429 || error?.code === "resource-exhausted" ||
      raw.includes("rate_limit_exceeded") ||
      raw.includes("rate limit")) {
    return new SttJobError({
      code: "resource-exhausted",
      kind: "rate_limit",
      message: "短時間の利用が集中しています。少し待って再度お試しください。",
      retryable: true,
      cause: error,
    });
  }
  if (status >= 500 || raw.includes("service unavailable")) {
    return new SttJobError({
      code: "unavailable",
      kind: "server",
      message: "音声解析サービスに一時的な問題が発生しています。",
      retryable: true,
      cause: error,
    });
  }
  if (raw.includes("timeout") || raw.includes("timed out") ||
      raw.includes("deadline")) {
    return new SttJobError({
      code: "deadline-exceeded",
      kind: "timeout",
      message: "音声解析に時間がかかっています。",
      retryable: true,
      cause: error,
    });
  }
  if (raw.includes("econnreset") || raw.includes("enotfound") ||
      raw.includes("network") || raw.includes("fetch failed")) {
    return new SttJobError({
      code: "unavailable",
      kind: "network",
      message: "音声解析に接続できませんでした。",
      retryable: true,
      cause: error,
    });
  }
  if (error?.code === "not-found" || raw.includes("not-found") ||
      raw.includes("no such object") ||
      raw.includes("音声ファイルが見つかりません")) {
    return new SttJobError({
      code: "not-found",
      kind: "file_not_found",
      message: "録音ファイルが見つかりません。もう一度録音してください。",
      retryable: false,
      cause: error,
    });
  }
  if (error?.code === "unauthenticated" ||
      error?.code === "permission-denied" ||
      raw.includes("session") || raw.includes("セッション") ||
      raw.includes("unauthenticated") || raw.includes("permission-denied")) {
    return new SttJobError({
      code: "unauthenticated",
      kind: "session_expired",
      message: "ログインの有効期限が切れました。もう一度ログインしてください。",
      retryable: false,
      cause: error,
    });
  }
  if (status === 400 || error?.code === "invalid-argument" ||
      raw.includes("invalid audio") ||
      raw.includes("unsupported") || raw.includes("音声形式")) {
    return new SttJobError({
      code: "invalid-argument",
      kind: "invalid_audio",
      message: "録音形式を確認できません。もう一度録音してください。",
      retryable: false,
      cause: error,
    });
  }
  return new SttJobError({
    code: "internal",
    kind: "unknown",
    message: "音声解析に失敗しました。",
    retryable: true,
    cause: error,
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function claimJob({ db, ref, authUid, recordingId, storagePath, nowMs }) {
  let decision;
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const data = snap.exists ? snap.data() : {};

    if (data.status === "completed" &&
        Number(data.expiresAtMillis || 0) > nowMs && data.result) {
      decision = { action: "cached", result: data.result };
      return;
    }
    if (data.status === "processing" &&
        Number(data.leaseExpiresAtMillis || 0) > nowMs) {
      decision = { action: "wait" };
      return;
    }
    if (data.status === "failed" && data.retryable === false &&
        Number(data.expiresAtMillis || 0) > nowMs) {
      decision = {
        action: "failed",
        error: new SttJobError({
          code: String(data.errorCode || "internal"),
          kind: String(data.errorKind || "unknown"),
          message: String(data.errorMessage || "音声解析に失敗しました。"),
          retryable: false,
        }),
      };
      return;
    }

    decision = { action: "owner" };
    transaction.set(ref, {
      authUid,
      recordingId,
      storagePath,
      status: "processing",
      attempt: Number(data.attempt || 0) + 1,
      leaseExpiresAtMillis: nowMs + PROCESSING_LEASE_MS,
      updatedAtMillis: nowMs,
      expiresAtMillis: nowMs + COMPLETED_CACHE_MS,
      // Firestore TTLを有効化する際にそのまま指定できるTimestamp field。
      // 判定自体はテスト可能なexpiresAtMillisを使用する。
      expiresAt: new Date(nowMs + COMPLETED_CACHE_MS),
      retryable: null,
      errorCode: null,
      errorKind: null,
      errorMessage: null,
    }, { merge: true });
  });
  return decision;
}

async function waitForOwner({ ref, deadlineMs, now, wait }) {
  while (now() < deadlineMs) {
    await wait(POLL_INTERVAL_MS);
    const snap = await ref.get();
    const data = snap.exists ? snap.data() : {};
    if (data.status === "completed" && data.result) {
      return { action: "cached", result: data.result };
    }
    if (data.status === "failed") {
      return {
        action: "failed",
        error: new SttJobError({
          code: String(data.errorCode || "internal"),
          kind: String(data.errorKind || "unknown"),
          message: String(data.errorMessage || "音声解析に失敗しました。"),
          retryable: data.retryable === true,
        }),
      };
    }
    if (data.status !== "processing" ||
        Number(data.leaseExpiresAtMillis || 0) <= now()) {
      return { action: "reclaim" };
    }
  }
  throw new SttJobError({
    code: "deadline-exceeded",
    kind: "timeout",
    message: "音声解析に時間がかかっています。",
    retryable: true,
  });
}

async function runIdempotentTranscription({
  db,
  authUid,
  recordingId: rawRecordingId,
  storagePath,
  execute,
  now = () => Date.now(),
  wait = sleep,
}) {
  const recordingId = normalizeRecordingId(rawRecordingId, storagePath);
  const jobId = buildJobId(authUid, recordingId);
  const ref = db.collection(COLLECTION).doc(jobId);
  const waitDeadlineMs = now() + PROCESSING_LEASE_MS;

  for (;;) {
    const decision = await claimJob({
      db,
      ref,
      authUid,
      recordingId,
      storagePath,
      nowMs: now(),
    });
    if (decision.action === "cached") {
      return { result: decision.result, cached: true, jobId };
    }
    if (decision.action === "failed") throw decision.error;
    if (decision.action === "wait") {
      const waited = await waitForOwner({
        ref,
        deadlineMs: waitDeadlineMs,
        now,
        wait,
      });
      if (waited.action === "cached") {
        return { result: waited.result, cached: true, jobId };
      }
      if (waited.action === "failed") throw waited.error;
      continue;
    }

    try {
      const result = await execute({ jobId, recordingId });
      const completedAt = now();
      await ref.set({
        status: "completed",
        result,
        retryable: false,
        leaseExpiresAtMillis: 0,
        updatedAtMillis: completedAt,
        expiresAtMillis: completedAt + COMPLETED_CACHE_MS,
        expiresAt: new Date(completedAt + COMPLETED_CACHE_MS),
      }, { merge: true });
      return { result, cached: false, jobId };
    } catch (rawError) {
      const error = classifySttError(rawError);
      const failedAt = now();
      await ref.set({
        status: "failed",
        result: null,
        retryable: error.retryable,
        errorCode: error.code,
        errorKind: error.kind,
        errorMessage: error.message,
        leaseExpiresAtMillis: 0,
        updatedAtMillis: failedAt,
        expiresAtMillis: failedAt + (error.retryable
          ? 0
          : PERMANENT_FAILURE_CACHE_MS),
        expiresAt: new Date(failedAt + (error.retryable
          ? 0
          : PERMANENT_FAILURE_CACHE_MS)),
      }, { merge: true });
      throw error;
    }
  }
}

module.exports = {
  COLLECTION,
  SttJobError,
  buildJobId,
  classifySttError,
  normalizeRecordingId,
  runIdempotentTranscription,
};
