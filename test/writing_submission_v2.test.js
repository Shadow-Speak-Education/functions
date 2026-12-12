"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { submitWritingV2, retryAfterMs } = require("../writing_submission_v2");
const { currentRubricVersion } = require("../writing_rubric");
const { validatePerformanceTestData } = require("../writing_performance");
const wait = () => new Promise(resolve => setImmediate(resolve));

test("minimum is enforced before reserving a versioned submission, and the version is saved", async () => {
  const h = harness();
  const options = blockBelowMinimum => ({
    validateTest: value => validatePerformanceTestData({
      ...value, rubricVersion: currentRubricVersion, prompt: "Write a short answer.",
      minWords: 4, blockBelowMinimum,
    }),
    evaluator: async () => ({ aiTotalScore: 12 }),
  });
  await assert.rejects(h.run(options(true)), /最低4語/);
  assert.equal(h.saved(), undefined);
  const result = await h.run(options(false));
  assert.equal(h.saved().rubricVersion, currentRubricVersion);
  assert.equal(h.saved().rubricTotalPoints, 16);
  assert.equal(result.rubricVersion, currentRubricVersion);
});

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

test("the first open generates exactly one saved improvement, also across clients", async () => {
  const h = harness();
  let release, polishCalls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const polish = async ({ text }) => {
    polishCalls++;
    assert.equal(text, "I have written it.");
    return gate;
  };
  await h.run({
    evaluator: async () => ({ aiTotalScore: 17, minimalCorrectedText: "I have written it." }),
    polish,
  });
  assert.equal(polishCalls, 0);
  assert.equal(h.saved().polishedText, undefined);

  const firstOpen = h.run({ data: { polish: true }, polish });
  await wait();
  assert.equal((await h.run({ data: { polish: true }, polish })).polishStatus, "processing");
  assert.equal(polishCalls, 1);
  release("I have finished writing it.");
  assert.equal((await firstOpen).polishedText, "I have finished writing it.");
  assert.equal((await h.run({ data: { polish: true }, polish })).polishedText,
    "I have finished writing it.");
  assert.equal(h.saved().aiTotalScore, 17);
  assert.equal(polishCalls, 1);
});
