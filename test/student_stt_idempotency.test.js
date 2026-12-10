"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  SttJobError,
  classifySttError,
  runIdempotentTranscription,
} = require("../student_stt_idempotency");

function createFakeFirestore() {
  const documents = new Map();
  let transactionTail = Promise.resolve();

  const clone = (value) => value == null
    ? value
    : JSON.parse(JSON.stringify(value));
  const refFor = (path) => ({
    path,
    async get() {
      const value = documents.get(path);
      return {
        exists: value != null,
        data: () => clone(value),
      };
    },
    async set(value, options = {}) {
      const before = documents.get(path) || {};
      documents.set(path, clone(options.merge ? { ...before, ...value } : value));
    },
  });

  return {
    collection(name) {
      return { doc: (id) => refFor(`${name}/${id}`) };
    },
    runTransaction(callback) {
      const run = transactionTail.then(async () => {
        const pending = [];
        const transaction = {
          get: (ref) => ref.get(),
          set(ref, value, options) {
            pending.push(() => ref.set(value, options));
          },
        };
        const result = await callback(transaction);
        for (const write of pending) await write();
        return result;
      });
      transactionTail = run.catch(() => {});
      return run;
    },
    documents,
  };
}

const immediateWait = () => new Promise((resolve) => setImmediate(resolve));

test("same recording concurrently executes Whisper only once", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const execute = async () => {
    calls += 1;
    await gate;
    return { text: "hello" };
  };

  const common = {
    db,
    authUid: "student-a",
    recordingId: "recording_12345678",
    storagePath: "users/student-a/recordings/a.wav",
    execute,
    wait: immediateWait,
  };
  const first = runIdempotentTranscription(common);
  const second = runIdempotentTranscription(common);
  await immediateWait();
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(calls, 1);
  assert.equal(a.result.text, "hello");
  assert.equal(b.result.text, "hello");
  assert.equal([a.cached, b.cached].filter(Boolean).length, 1);
});

test("completed result is reused after a client wait timeout", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  const input = {
    db,
    authUid: "student-a",
    recordingId: "recording_abcdefgh",
    storagePath: "users/student-a/recordings/slow.wav",
    execute: async () => {
      calls += 1;
      return { text: "slow result" };
    },
    wait: immediateWait,
  };

  const first = await runIdempotentTranscription(input);
  const laterScreen = await runIdempotentTranscription(input);
  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(laterScreen.cached, true);
});

test("legacy client without recordingId reuses the storage-path job", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  const input = {
    db,
    authUid: "student-a",
    storagePath: "users/student-a/recordings/legacy.wav",
    execute: async () => ({ text: `legacy-${++calls}` }),
    wait: immediateWait,
  };

  const first = await runIdempotentTranscription(input);
  const second = await runIdempotentTranscription(input);

  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.result.text, "legacy-1");
  assert.equal(first.jobId, second.jobId);
});

test("expired completed cache is never reused and is reprocessed", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  let currentTime = 1_000_000;
  const input = {
    db,
    authUid: "student-a",
    recordingId: "recording_expired1",
    storagePath: "users/student-a/recordings/expired.wav",
    execute: async () => ({ text: `result-${++calls}` }),
    now: () => currentTime,
    wait: immediateWait,
  };

  const first = await runIdempotentTranscription(input);
  const stored = db.documents.get(
    `serverWhisperTranscriptionJobs/${first.jobId}`,
  );
  stored.expiresAtMillis = currentTime - 1;
  db.documents.set(
    `serverWhisperTranscriptionJobs/${first.jobId}`,
    stored,
  );
  currentTime += 1_000;

  const second = await runIdempotentTranscription(input);
  assert.equal(calls, 2);
  assert.equal(second.cached, false);
  assert.equal(second.result.text, "result-2");
});

test("same recording id is isolated by authenticated student", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  const run = (authUid) => runIdempotentTranscription({
    db,
    authUid,
    recordingId: "recording_shared1",
    storagePath: `users/${authUid}/recordings/a.wav`,
    execute: async () => ({ text: `result-${++calls}` }),
    wait: immediateWait,
  });
  const [a, b] = await Promise.all([run("student-a"), run("student-b")]);
  assert.equal(calls, 2);
  assert.notEqual(a.jobId, b.jobId);
});

test("quota and session errors are permanent; rate/network can retry", () => {
  const quota = classifySttError(new Error("insufficient_quota"));
  assert.equal(quota.kind, "quota");
  assert.equal(quota.retryable, false);

  const session = classifySttError(new Error("student session expired"));
  assert.equal(session.kind, "session_expired");
  assert.equal(session.retryable, false);

  const missing = new Error("No such object");
  missing.code = "not-found";
  assert.equal(classifySttError(missing).kind, "file_not_found");
  assert.equal(classifySttError(missing).retryable, false);

  const invalidAudio = new Error("invalid audio format");
  invalidAudio.status = 400;
  assert.equal(classifySttError(invalidAudio).kind, "invalid_audio");
  assert.equal(classifySttError(invalidAudio).retryable, false);

  const rateError = new Error("rate_limit_exceeded");
  rateError.status = 429;
  const rate = classifySttError(rateError);
  assert.equal(rate.kind, "rate_limit");
  assert.equal(rate.retryable, true);

  const firebaseRate = new Error("短時間の利用回数が上限に達しました");
  firebaseRate.code = "resource-exhausted";
  assert.equal(classifySttError(firebaseRate).kind, "rate_limit");

  const network = classifySttError(new Error("ECONNRESET"));
  assert.equal(network.kind, "network");
  assert.equal(network.retryable, true);
});

test("permanent failure is cached and does not call Whisper again", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  const input = {
    db,
    authUid: "student-a",
    recordingId: "recording_quota123",
    storagePath: "users/student-a/recordings/quota.wav",
    execute: async () => {
      calls += 1;
      throw new Error("insufficient_quota");
    },
    wait: immediateWait,
  };

  await assert.rejects(
    () => runIdempotentTranscription(input),
    (error) => error instanceof SttJobError && error.kind === "quota",
  );
  await assert.rejects(
    () => runIdempotentTranscription(input),
    (error) => error instanceof SttJobError && error.kind === "quota",
  );
  assert.equal(calls, 1);
});

test("transient failure is retried only by a new explicit request", async () => {
  const db = createFakeFirestore();
  let calls = 0;
  const input = {
    db,
    authUid: "student-a",
    recordingId: "recording_network1",
    storagePath: "users/student-a/recordings/network.wav",
    execute: async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      return { text: "recovered" };
    },
    wait: immediateWait,
  };

  await assert.rejects(
    () => runIdempotentTranscription(input),
    (error) => error instanceof SttJobError && error.retryable,
  );
  const retried = await runIdempotentTranscription(input);
  assert.equal(calls, 2);
  assert.equal(retried.result.text, "recovered");
});
