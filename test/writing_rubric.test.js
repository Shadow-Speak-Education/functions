"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { publicTestData, validatePerformanceTestData, RUBRIC_KEYS } = require("../writing_performance");
const { countWritingWords } = require("../writing_helpers");
const { buildVersionedWritingScore, buildWritingScore, scoreWritingV2 } = require("../writing_scoring_v2");
const {
  currentRubricVersion, definitionFor, accuracyResult, accuracyMaxErrors, assessWordCount,
  countVersionedWords, buildRubricView, assessConditions, rubricCatalog,
} = require("../writing_rubric");

const draft = data => validatePerformanceTestData({
  rubricVersion: currentRubricVersion, prompt: "What should we do?", ...data,
});
const word = count => Array(count).fill("write").join(" ");
const evaluation = {
  contentOrganization: { score: 4, reasonJa: "構成が明快です。" },
  vocabulary: { score: 4, reasonJa: "語彙が適切です。" },
};
const scoreOf = (config, count) => {
  const match = assessWordCount(config, count);
  return [match.score, match.zeroTotal];
};

test("conditions decide 16 or 20 at creation, and the allocation total is fixed", () => {
  const none = draft({ conditions: ["  "] });
  assert.equal(none.totalPoints, 16);
  assert.equal(none.rubric.conditions, undefined);
  assert.deepEqual(Object.keys(none.rubric), ["contentOrganization", "vocabulary", "accuracy", "wordCount"]);
  assert.equal(draft({ conditions: ["Give two reasons."] }).totalPoints, 20);
  assert.throws(() => draft({ rubric: { wordCount: 3 } }), /16/);
  const weighted = draft({ rubric: { wordCount: 6, accuracy: 2 } });
  assert.equal(weighted.totalPoints, 16);
  assert.throws(() => draft({ conditions: Array(6).fill("条件") }), /5件/);
  assert.throws(() => draft({ conditions: ["語".repeat(61)] }), /60字/);
  assert.throws(() => draft({ rubricVersion: "wrong-version" }), /採点基準/);
});

test("word grades: both bounds, exactly 50/75/90 and 110/125 percent, and zero words", () => {
  const graded = draft({ minWords: 80, maxWords: 120 });
  for (const [n, score, zero] of [
    [0, 0, true], [39, 0, true], [40, 1, false], [59, 1, false],
    [60, 2, false], [71, 2, false], [72, 3, false], [79, 3, false],
    [80, 4, false], [120, 4, false], [121, 3, false], [132, 3, false],
    [133, 2, false], [150, 2, false], [151, 1, false],
  ]) assert.deepEqual(scoreOf(graded, n), [score, zero], String(n));
  assert.deepEqual(scoreOf(draft({ minWords: 80 }), 500), [4, false]);
  assert.deepEqual(scoreOf(draft({ maxWords: 80 }), 1), [4, false]);
  assert.deepEqual(scoreOf(draft({ maxWords: 80 }), 101), [1, false]);
  assert.deepEqual(scoreOf(draft({ minWords: 81 }), 72), [2, false]);
  assert.deepEqual(scoreOf(draft({ minWords: 81 }), 73), [3, false]);
  assert.deepEqual(scoreOf(draft({ minWords: 80, wordLimitMode: "wordOnly" }), 39), [0, false]);
  assert.deepEqual(scoreOf(draft({ maxWords: 80, wordLimitMode: "strict" }), 81), [0, true]);
  for (const mode of ["graded", "wordOnly", "strict"]) assert.deepEqual(
    scoreOf(draft({ wordLimitMode: mode }), 0), [0, true],
  );
});

test("changing the canonical definition changes both the chart and the actual calculation", () => {
  const original = definitionFor(currentRubricVersion);
  const modified = structuredClone(original);
  modified.levels.standard.accuracy[0] = 5;
  modified.wordCount.bands[1].minPercent = 85;
  const config = draft({ minWords: 80, maxWords: 120 });
  assert.equal(accuracyResult(4, 80, "standard", original).baseScore, 2);
  assert.equal(accuracyResult(4, 80, "standard", modified).baseScore, 4);
  const changed = buildRubricView(config, { definition: modified });
  const accuracy = changed.rows.find(r => r.key === "accuracy");
  assert.equal(accuracy.cells[0].text, "誤りが語数の5%以下");
  assert.equal(accuracy.cells[0].note, "80語なら4件まで");
  assert.match(changed.rows.find(r => r.key === "wordCount").cells[1].text, /85%/);
  assert.equal(assessWordCount(config, 68, original).baseScore, 2);
  assert.equal(assessWordCount(config, 68, modified).baseScore, 3);
  const scored = buildVersionedWritingScore({
    test: config, text: word(68), edits: [], evaluation, definition: modified,
  });
  assert.equal(scored.aiScores.wordCount.score, 3);
  assert.deepEqual(original.levels.standard.accuracy.map(x => accuracyMaxErrors(x, 80)), [1, 3, 5, 8]);
});

test("the number shown in the rubric is the same boundary used for rounded rates", () => {
  const def = definitionFor(currentRubricVersion);
  for (const [level, { accuracy }] of Object.entries(def.levels)) {
    for (const words of [15, 40, 80, 97, 2000]) {
      accuracy.forEach((limit, i) => {
        const allowed = accuracyMaxErrors(limit, words);
        assert(accuracyResult(allowed, words, level).baseScore >= 4 - i);
        assert(accuracyResult(allowed + 1, words, level).baseScore < 4 - i);
      });
    }
  }
});

test("conditions use only supplied indices, accept only exact evidence and use matching thresholds", () => {
  const text = "Because I love it, I do it every week.";
  const evaluate = values => assessConditions(values.map((_, i) => "C" + i), values.map((value, index) =>
    ({ index: index + 1, value, evidence: value ? "Because I love it" : "" })), text);
  for (const [values, score] of [
    [[1, 1], 4], [[1, 0.5], 3], [[1, 0], 2], [[0.5, 0], 1], [[0, 0], 0],
  ]) assert.equal(evaluate(values).baseScore, score);
  assert.equal(assessConditions([], undefined, text), null);
  assert.throws(() => assessConditions(["C"], [{ index: 1, value: 1, evidence: "Invented" }], text), /evidence/);
  assert.throws(() => assessConditions(["C"], [{ index: 2, value: 1, evidence: "Because" }], text), /evidence/);
});

test("server hides rubric content and examples before serializing the student payload", () => {
  for (const [flags, table, example] of [
    [{}, true, true],
    [{ showRubricToStudents: false, showRubricPointsToStudents: true }, false, false],
    [{ showRubricToStudents: true, showRubricPointsToStudents: false }, true, false],
  ]) {
    const doc = { id: "fixture", data: () => draft({ ...flags, modelAnswer: "teacher-only-reference",
      aiTeacherInstruction: "teacher-only-instructions", conditions: ["because を使う"] }) };
    const response = publicTestData(doc);
    assert.equal(Object.hasOwn(response, "rubricView"), table);
    assert.equal(Object.hasOwn(response.rubricView ?? {}, "example"), example);
    assert.equal(Object.hasOwn(response.rubricView?.rows?.[0] ?? {}, "watching"), example);
    assert.equal(JSON.stringify(response).includes("teacher-only"), false);
    assert.deepEqual(response.conditions, ["because を使う"]);
    assert.equal(response.totalPoints, 20);
  }
});

test("old standard, strict and flexible still use the old five keys and unchanged totals", () => {
  const original = Array.from({ length: 79 }, (_, i) => "word" + i).join(" ");
  const scores = Object.fromEntries(RUBRIC_KEYS.map(k =>
    [k, { basic: 4, standard: 4, advanced: 4, reasonJa: "確認" }]));
  for (const [mode, result] of [["standard", 0], ["strict", 0], ["flexible", 16]]) {
    const test = validatePerformanceTestData({ prompt: "write", minWords: 80, maxWords: 120,
      wordLimitMode: mode, rubric: Object.fromEntries(RUBRIC_KEYS.map(k => [k, 4])) });
    const score = buildWritingScore({ test, text: original, edits: [], evaluation: scores });
    assert.equal(score.rubricVersion, undefined);
    assert.deepEqual(Object.keys(score.aiScores), RUBRIC_KEYS);
    assert.equal(score.aiTotalScore, result);
  }
});

test("word counter retained the production definition, including only one connector", () => {
  const fixtures = [
    ["I\u2019m well-known: 2026...", 4], ["I'm well-known: 2026...", 3],
    ["state-of-the-art", 2], ["--- 日本語 123 abc_3", 3], ["ab\u0000cd", 1],
  ];
  for (const [s, count] of fixtures) {
    assert.equal(countWritingWords(s), count);
    assert.equal(countVersionedWords(s), count);
  }
  assert.equal(rubricCatalog().defaultWordMode, "graded");
});

test("only two calls use the same standard phrases; hidden examples calibrate without extra calls", async () => {
  const calls = [];
  const config = draft({ prompt: "Use three sources.", conditions: ["Write because"], modelAnswer: "example" });
  const responseFor = value => ({ ok: true, text: async () => JSON.stringify({
    choices: [{ message: { content: JSON.stringify(value) } }],
  }) });
  const result = await scoreWritingV2({
    test: config, text: "I care because health matters.", apiKey: "test-fixture-only",
    fetchImpl: async (_, request) => {
      const body = JSON.parse(request.body);
      calls.push(body);
      return responseFor(body.response_format.json_schema.name === "classify_writing"
        ? { edits: [] }
        : { ...evaluation, conditions: [{ index: 1, value: 1, evidence: "because health matters" }] });
    },
  });
  assert.equal(calls.length, 2);
  const request = calls.find(x => x.response_format.json_schema.name === "evaluate_writing_rubric");
  const data = JSON.parse(request.messages[1].content);
  assert.deepEqual(data.conditions, [{ index: 1, condition: "Write because" }]);
  assert.equal(data.calibrationExample, "example");
  assert.match(request.messages[0].content, /Never require the same ideas or wording/);
  assert.equal(data.criteria[0].cells[0].text,
    buildRubricView(config).rows.find(row => row.key === "contentOrganization").cells[0].text);
  assert.equal(result.aiTotalScore, 20);
  assert.equal(result.rubricVersion, currentRubricVersion);
});
