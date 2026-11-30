"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { submitWritingV2, retryAfterMs } = require("../writing_submission_v2");
const wait = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  let body;
  let tail = Promise.resolve();
  let currentTime = 10000;
  const testRef = {};
  const submissionRef = {};
  const db = {
    runTransaction(fn) {
      const work = tail.then(() => fn({
        get: async ref => ({ exists: ref === testRef || body != null,
          data: () => ref === testRef ? { isActive: true,
            showEvaluationToStudents: true, showProvisionalEvaluationToStudents: true } : body }),
        create: (_, value) => { assert.equal(body, undefined); body = value; },
        update: (_, change) => { body = { ...body, ...change }; },
      }));
      tail = work.catch(() => {});
      return work;
    },
  };
  const data = { schoolId: "test-school", studentId: "test-student",
    submissionId: "a1234567-0000-4000-8000-000000000012" };
  const run = options => submitWritingV2({
    db, testRef, submissionRef, data,
    session: { schoolId: "test-school", studentInternalUid: "test-student" },
    classId: "test-class", testId: "test-id", text: "I wrote it.", wordCount: 3,
    validateTest: value => value, apiKey: "test-only", now: () => currentTime, ...options,
  });
  return { run, data, saved: () => body, jump: () => { currentTime += retryAfterMs + 1; } };
}

test("processes one request, replays a lost response, and saves before optional polish", async () => {
  const h = harness();
  let resolve, open = 0;
  const gate = new Promise(done => { resolve = done; });
  const evaluator = async () => { open++; return gate; };
  const first = h.run({ evaluator });
  await wait();
  const duplicate = await h.run({ evaluator });
  assert.equal(duplicate.scoringStatus, "processing");
  assert.equal(open, 1);
  resolve({ writingScoringVersion: 2, aiTotalScore: 15 });
  assert.equal((await first).aiTotalScore, 15);
  assert.equal((await h.run({ evaluator })).aiTotalScore, 15);
  assert.equal(open, 1);
  await h.run({ data: { ...h.data, polish: true },
    polish: async () => { throw new Error("AI unavailable"); } });
  assert.equal(h.saved().scoringStatus, "completed");
  assert.equal(h.saved().submittedText, "I wrote it.");
  assert.equal(h.saved().aiTotalScore, 15);
  assert.equal(h.saved().polishStatus, "failed");
  await assert.rejects(h.run({ data: { ...h.data, studentId: "other" }, evaluator }));
});

test("a stale claim retries once and a late first result cannot overwrite it", async () => {
  const h = harness();
  let finish;
  const first = h.run({ evaluator: () => new Promise(done => { finish = done; }) });
  await wait();
  h.jump();
  assert.equal((await h.run({ evaluator: async () => ({ aiTotalScore: 19 }) })).aiTotalScore, 19);
  finish({ aiTotalScore: 11 });
  assert.equal((await first).aiTotalScore, 19);
  assert.equal(h.saved().scoringGeneration, 2);
  assert.equal(h.saved().aiTotalScore, 19);
});
