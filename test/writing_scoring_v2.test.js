"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { countWritingWords } = require("../writing_helpers");
const { buildWritingScore, wordRequirement, repetitionOf } = require("../writing_scoring_v2");
const { writingReadAloudResult, writingReadAloudProgress } = require("../writing_performance");

const essay = [
  "My dream is to be a teacher.",
  "This is because I want to change the education system of learning English. Now, it doesn't fit with the students who want to foster students' attitude toward speaking in English.",
  "For example, I want to make kinds of institutions to learn interaction system.",
  "Furthermore, I'd like to enjoy the life as a teacher.",
  "I had a good experience. of studying as a student thanks to a teacher.",
  "I want to be like kind of teacher. This is the reason why I want to be a teacher.",
].join("\n");
const prompt = "あなたの将来の夢について書きなさい";
const rubric = Object.fromEntries(["content", "accuracy", "vocabulary", "organization", "requirements"]
  .map(key => [key, { key, label: key, maxScore: 4 }]));
const row = { basic: 4, standard: 4, advanced: 3, reasonJa: "理由と具体例があります。" };
const evaluation = { content: row, vocabulary: row, organization: row, requirements: { ...row, advanced: 4 }};
const requiredEdits = [
  { type: "grammar", original: "experience. of", corrected: "experience of", reasonJa: "途中のピリオドを削除" },
  { type: "grammar", original: "like kind of teacher", corrected: "that kind of teacher", reasonJa: "語の組み合わせを修正" },
  { type: "grammar", original: "to learn interaction system", corrected: "to learn an interaction system", reasonJa: "冠詞を追加" },
  { type: "expression", original: "Furthermore", corrected: "Also", reasonJa: "より自然な表現" },
];

const score = (evaluationLevel, minWords, maxWords, edits = requiredEdits) =>
  buildWritingScore({ test: { evaluationLevel, rubric, minWords, maxWords, prompt },
    text: essay, edits, evaluation });

test("93-word fixture: red only in minimal text, no double deductions, optional green", () => {
  assert.equal(countWritingWords(essay), 93);
  const result = score("standard", 40, 70, [...requiredEdits, requiredEdits[0]]);
  assert.equal(result.corrections.length, 3);
  assert.equal(result.optionalCorrections.length, 1);
  assert.equal(result.writingDetails.density, 3.2);
  assert.match(result.minimalCorrectedText, /experience of/);
  assert.match(result.minimalCorrectedText, /that kind of teacher/);
  assert.match(result.minimalCorrectedText, /Furthermore/);
  assert.equal(result.aiScores.requirements.score, 0);
  assert.equal(result.aiScores.vocabulary.score, 3);
  const advanced = score("advanced", 80, 120);
  assert.equal(advanced.aiScores.accuracy.score, 2);
  assert.equal(result.aiScores.accuracy.score, 3);
  assert.equal(advanced.aiScores.vocabulary.score, 1);
  assert.equal(advanced.aiScores.requirements.score, 4);
  const repetitions = repetitionOf(essay, prompt);
  assert.ok(repetitions.phrases.some(p => p.text === "i want to" && p.count === 4));
  assert.ok(repetitions.words.some(p => p.text === "teacher" && p.count === 5));
  assert.ok(repetitions.words.some(p => p.text === "want" && p.count === 5));
  assert.ok(!repetitionOf(essay, "Will you be a teacher?").words.some(p => p.text === "teacher"));
  assert.equal(repetitionOf("it is a. It is a. It is a.", "").detected, false);
  assert.equal(repetitionOf("I want. to read. I want. to read. I want. to read.", "").detected, false);
  for (const level of ["standard", "advanced"]) {
    for (const limits of [[40, 70], [80, 120]]) {
      const assessed = score(level, ...limits);
      console.info("FIXTURE", JSON.stringify({ level, limits, words: 93,
        red: assessed.corrections.length, green: assessed.optionalCorrections.length,
        density: assessed.writingDetails.density, total: assessed.aiTotalScore,
        scores: Object.fromEntries(Object.entries(assessed.aiScores).map(([k,v]) => [k,v.score])) }));
    }
  }
});

test("word limit modes at min−1, min, max, max+1; empty is zero", () => {
  for (const [mode, below, above] of [["standard", true, false], ["strict", true, true],
    ["flexible", false, false]]) {
    assert.deepEqual([39, 40, 70, 71].map(n => wordRequirement(mode, n, 40, 70)),
      [{ outside: true, zeroTotal: below }, { outside: false, zeroTotal: false },
       { outside: false, zeroTotal: false }, { outside: true, zeroTotal: above }]);
  }
  const empty = buildWritingScore({ test: { evaluationLevel: "standard", rubric },
    text: "", edits: [], evaluation: {} });
  assert.equal(empty.aiTotalScore, 0);
});

test("requirements never deduct based on an invented condition", () => {
  const assess = nonLengthCondition => buildWritingScore({
    test: { evaluationLevel: "standard", rubric, prompt,
      instructions: "becauseを1回以上使うこと", minWords: 80, maxWords: 120 },
    text: essay, edits: requiredEdits,
    evaluation: { ...evaluation, nonLengthCondition,
      requirements: { basic: 2, standard: 2, advanced: 2, reasonJa: "指定条件の評価" } },
  }).aiScores.requirements;
  assert.equal(assess("").score, 4);
  assert.equal(assess("架空の条件").score, 4);
  assert.equal(assess("becauseを1回以上使うこと").score, 2);
});

test("Writing read aloud ignores inserted words and requires exactly 80%", () => {
  const words = Array.from({ length: 100 }, (_, i) => "word" + i);
  const reference = words.join(" ");
  for (const n of [79, 80, 81]) {
    const actual = "extra " + words.slice(0, n).join(" ") + " extra";
    assert.deepEqual(writingReadAloudResult(reference, actual),
      { accuracy: n, passed: n >= 80 });
  }
  assert.deepEqual(writingReadAloudResult("I don't know that answer.",
    "I dont actually that answer!"), { accuracy: 80, passed: true });
});

test("only the third evaluated failure allows progress as unmet", () => {
  const one = writingReadAloudProgress(null, false);
  assert.deepEqual(one, { completed: false, count: 1, unmet: false });
  const two = writingReadAloudProgress({ readAloudAttemptCount: one.count }, false);
  assert.deepEqual(two, { completed: false, count: 2, unmet: false });
  const three = writingReadAloudProgress({ readAloudAttemptCount: two.count }, false);
  assert.deepEqual(three, { completed: true, count: 3, unmet: true });
  assert.deepEqual(writingReadAloudProgress({ readAloudAttemptCount: 1 }, true),
    { completed: true, count: 2, unmet: false });
});

test("density rounded to one decimal uses each level's documented table", () => {
  const basis = "one two three four five six " + "words ".repeat(87);
  const edits = ["one", "two", "three", "four", "five", "six"].map(original =>
    ({ original, corrected: "different", type: "spelling", reasonJa: "テスト" }));
  const expected = [[4,4,4],[4,4,3],[4,3,3],[3,3,2],[3,2,2],[3,2,1],[2,2,1]];
  for (let n = 0; n <= 6; n++) {
    const values = ["basic", "standard", "advanced"].map(level =>
      buildWritingScore({ test: { evaluationLevel: level, rubric }, text: basis,
        edits: edits.slice(0, n), evaluation }).aiScores.accuracy.score);
    assert.deepEqual(values, expected[n]);
  }
});
