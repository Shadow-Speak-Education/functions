"use strict";

const v1 = require("./writing_rubric_v1.json");
const { WritingFunctionError } = require("./writing_helpers");

const definitions = Object.freeze({ [v1.rubricVersion]: v1 });
const currentRubricVersion = v1.rubricVersion;
const invalid = message => new WritingFunctionError("invalid-argument", message);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function definitionFor(version) {
  if (typeof version !== "string" || !hasOwn(definitions, version)) {
    throw invalid("対応していない採点基準です。");
  }
  return definitions[version];
}

function normalizeConditions(input, definition) {
  if (input == null) return [];
  const limit = definition.conditions;
  if (!Array.isArray(input) || input.length > limit.maxItems) {
    throw invalid("指定条件は" + limit.maxItems + "件までです。");
  }
  const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
  return input.map(value => {
    if (typeof value !== "string" || value.length > limit.maxLength * 20) {
      throw invalid("指定条件が不正です。");
    }
    const text = value.trim();
    if ([...segmenter.segment(text)].length > limit.maxLength) {
      throw invalid("指定条件は1件" + limit.maxLength + "字までです。");
    }
    return text;
  }).filter(Boolean);
}

function normalizeVersionedRubric(data) {
  const definition = definitionFor(data.rubricVersion);
  const conditions = normalizeConditions(data.conditions, definition);
  const rows = definition.criteria.filter(row => row.key !== "conditions" || conditions.length);
  const rubric = Object.fromEntries(rows.map(({ key, label, category }) => {
    const requested = data.rubric?.[key];
    const maxScore = requested == null ? definition.baseMax :
      (typeof requested === "object" ? requested.maxScore : requested);
    if (!Number.isInteger(maxScore) || maxScore < 1 || maxScore > rows.length * definition.baseMax) {
      throw invalid(label + "の配点を1以上の整数で入力してください。");
    }
    return [key, { key, label, category, maxScore }];
  }));
  const totalPoints = rows.length * definition.baseMax;
  if (Object.values(rubric).reduce((sum, row) => sum + row.maxScore, 0) !== totalPoints) {
    throw invalid("配点の合計を" + totalPoints + "点にしてください。");
  }
  const wordLimitMode = data.wordLimitMode ?? definition.wordCount.defaultMode;
  if (typeof wordLimitMode !== "string" || !hasOwn(definition.wordCount.modes, wordLimitMode)) {
    throw invalid("語数ルールが不正です。");
  }
  const showRubricToStudents = data.showRubricToStudents !== false;
  return {
    rubricVersion: definition.rubricVersion,
    conditions,
    rubric,
    totalPoints,
    wordLimitMode,
    blockBelowMinimum: data.blockBelowMinimum === true,
    showRubricToStudents,
    showRubricPointsToStudents: showRubricToStudents && data.showRubricPointsToStudents !== false,
    modelAnswer: String(data.modelAnswer ?? "").trim().slice(0, 2500),
  };
}

function countVersionedWords(text, definition = v1) {
  const rule = definition.wordCount;
  const normalized = String(text ?? "").replace(new RegExp(rule.controlCharacters, "g"), "");
  return (normalized.match(new RegExp(rule.pattern, "g")) || []).length;
}

function scaleRubricScore(score, allocated, definition = v1) {
  return Math.round(score * allocated / definition.baseMax);
}

function accuracyResult(errors, wordCount, level, definition = v1) {
  const power = 10 ** definition.accuracy.roundTo;
  const percentage = wordCount ? Math.round(errors * 100 * power / wordCount) / power : 0;
  const index = definition.levels[level].accuracy.findIndex(limit => percentage <= limit);
  return { percentage, baseScore: wordCount && index >= 0 ? definition.baseMax - index : 0 };
}

function accuracyMaxErrors(limit, wordCount, definition = v1) {
  // Invert the same rounded comparison. An exact half step rounds up.
  const power = 10 ** definition.accuracy.roundTo;
  return Math.ceil((limit * power * 2 + 1) * wordCount / (200 * power)) - 1;
}

function wordCountPolicy(test, definition = definitionFor(test.rubricVersion)) {
  const { minWords, maxWords, wordLimitMode } = test;
  const rule = definition.wordCount;
  const maximum = test.rubric.wordCount.maxScore;
  const low = percent => minWords == null ? 1 : Math.max(1, Math.ceil(minWords * percent / 100));
  const high = percent => maxWords == null || percent == null ? null : Math.floor(maxWords * percent / 100);
  const allowedBands = wordLimitMode === "graded" ? rule.bands : rule.bands.slice(0, 1);
  const bands = allowedBands.map(({ score, minPercent, maxPercent }) => ({
    min: low(minPercent),
    max: high(maxPercent),
    score: scaleRubricScore(score, maximum, definition),
    baseScore: score,
    zeroTotal: false,
  }));
  return {
    bands: [
      { min: 0, max: 0, score: 0, baseScore: 0, zeroTotal: true },
      ...bands,
      { min: 1, max: null, score: 0, baseScore: 0, zeroTotal: wordLimitMode !== "wordOnly" },
    ],
    pattern: rule.pattern,
    controlCharacters: rule.controlCharacters,
    description: rule.description,
    emptyLabel: rule.emptyLabel,
    maxScore: maximum,
    modeLabel: rule.modes[wordLimitMode].label,
  };
}

function assessWordCount(test, count, definition = definitionFor(test.rubricVersion)) {
  const result = wordCountPolicy(test, definition).bands.find(
    band => count >= band.min && (band.max == null || count <= band.max),
  );
  return {
    ...result,
    outside: (test.minWords != null && count < test.minWords) ||
      (test.maxWords != null && count > test.maxWords),
  };
}

function assessConditions(conditions, decisions, text, definition = v1) {
  if (!conditions.length) return null;
  if (!Array.isArray(decisions) || decisions.length !== conditions.length) {
    throw new Error("Missing Writing condition decisions");
  }
  const judgements = conditions.map((condition, at) => {
    const matches = decisions.filter(item => item?.index === at + 1);
    const decision = matches[0];
    const evidence = typeof decision?.evidence === "string" ? decision.evidence.trim() : "";
    if (matches.length !== 1 || !definition.conditions.states.includes(decision.value) ||
        (decision.value > 0 && !evidence) ||
        (evidence && (evidence.length > 500 || !text.includes(evidence)))) {
      throw new Error("Invalid Writing condition evidence");
    }
    return {
      condition,
      value: decision.value,
      evidence,
      status: definition.conditions.labels[definition.conditions.states.indexOf(decision.value)],
    };
  });
  const max = judgements.length;
  const fulfilled = judgements.reduce((sum, item) => sum + item.value, 0);
  const percentTimesCount = fulfilled * 100;
  const band = definition.conditions.bands.find(item => item.exclusive
    ? percentTimesCount > item.percentage * max : percentTimesCount >= item.percentage * max);
  return {
    judgements, fulfilled, max, percentage: percentTimesCount / max, baseScore: band.score,
  };
}

function wordCountCells(test, definition) {
  const min = test.minWords != null;
  const max = test.maxWords != null;
  const mode = test.wordLimitMode;
  const base = [min || max ? "指定の語数に入っている" : "語数の指定なし（1語以上で満点）"];
  if (mode !== "graded") {
    return [
      ...base, "—", "—", "—",
      mode === "strict" ? "範囲外または0語は総合0点" : "範囲外は「語数」だけ0点。0語は総合0点",
    ];
  }
  const bands = definition.wordCount.bands;
  for (let i = 1; i < bands.length; i++) {
    const band = bands[i];
    const parts = [];
    if (min) parts.push("最低語数の" + band.minPercent + "%以上");
    if (max) parts.push(band.maxPercent == null
      ? "最大語数の" + bands[i - 1].maxPercent + "%超" : "最大語数の" + band.maxPercent + "%まで");
    base.push(parts.join("／") || "—");
  }
  base.push(min ? "最低語数の" + bands.at(-1).minPercent + "%未満は総合0点" : "0語は総合0点");
  return base;
}

function buildRubricView(test, { withPoints = true, definition = definitionFor(test.rubricVersion) } = {}) {
  const level = definition.levels[test.evaluationLevel];
  const cells = {
    contentOrganization: level.contentOrganization,
    vocabulary: level.vocabulary,
    accuracy: [
      ...level.accuracy.map(n => "誤りが語数の" + n + "%以下"),
      "誤りが語数の" + level.accuracy.at(-1) + "%を超える",
    ],
    wordCount: wordCountCells(test, definition),
    conditions: definition.conditions.bands.map(band => band.text),
  };
  const repetitionNote = level.repetitionPenalty
    ? "同じ語句をくり返し使いすぎると「語彙・表現」から" + level.repetitionPenalty + "点引きます。"
    : "この評価レベルでは、同じ語句のくり返しによる減点はありません。";
  const notes = [
    definition.accuracy.description,
    repetitionNote + " " + definition.repetition.explanation,
    definition.wordCount.modes[test.wordLimitMode].summary,
    definition.wordCount.emptyLabel,
    "配点が" + definition.baseMax + "点以外の場合は、得点を配点に合わせて換算し、四捨五入します。",
    definition.note,
  ];
  if (test.conditions.length) {
    notes.push("指定条件は「満たす＝1／一部＝0.5／満たさない＝0」とし、合計を条件数で割ります。 " +
      definition.conditions.bands.map(({ score, percentage, exclusive }) =>
        (exclusive ? percentage + "%より多い" : score === definition.baseMax || score === 0
          ? percentage + "%" : percentage + "%以上") + "＝" + score + "点").join("、") + "。");
  } else {
    notes.push("指定条件が空欄のため、この課題では「指定条件」を採点しません。");
  }
  const rows = definition.criteria.filter(row => test.rubric[row.key]).map(row => ({
    key: row.key, label: row.label, category: row.category, maxScore: test.rubric[row.key].maxScore,
    cells: cells[row.key].map((text, i) => {
      let note = "";
      if (row.key === "accuracy" && test.minWords > 0) {
        const last = i === level.accuracy.length;
        const count = accuracyMaxErrors(level.accuracy[last ? i - 1 : i], test.minWords, definition);
        note = test.minWords + "語なら" + (last ? count + 1 + "件以上" : count + "件まで");
      }
      return { text, note };
    }),
    ...(withPoints ? {
      watching: row.watch,
      target: cells[row.key][0] + (row.key === "vocabulary" ? "。 " + repetitionNote : ""),
      ignoring: row.ignore,
    } : {}),
  }));
  const result = {
    rubricVersion: definition.rubricVersion,
    level: test.evaluationLevel,
    levelLabel: level.label,
    totalPoints: test.totalPoints,
    scoreColumns: Array.from({ length: definition.baseMax + 1 }, (_, i) => definition.baseMax - i),
    rows, notes, workflow: definition.workflow,
  };
  if (withPoints) {
    const sample = level.example;
    const exampleWordCount = countVersionedWords(sample.segments.map(s => s[1]).join(" "), definition);
    const errors = sample.segments.filter(s => s[2] === "red").length;
    const accuracy = accuracyResult(errors, exampleWordCount, test.evaluationLevel, definition);
    result.example = {
      ...sample, wordCount: exampleWordCount, errors, accuracy,
      condition: test.conditions.length ? sample.condition : "",
      segments: test.conditions.length ? sample.segments :
        sample.segments.map(s => s[2] === "purple" ? ["", s[1], "plain"] : s),
    };
    result.noDoubleDeduction = definition.noDoubleDeduction;
  }
  return result;
}

function rubricCatalog(definition = v1) {
  const rule = definition.wordCount;
  return {
    rubricVersion: definition.rubricVersion,
    baseMax: definition.baseMax,
    note: definition.note,
    criteria: definition.criteria.map(({ key, label, category }) => ({ key, label, category })),
    levels: Object.fromEntries(Object.entries(definition.levels).map(([id, { label, summary }]) =>
      [id, { label, summary }])),
    wordModes: rule.modes,
    defaultWordMode: rule.defaultMode,
    wordCountDescription: rule.description,
    boundsLimit: rule.boundsLimit,
    maxConditions: definition.conditions.maxItems,
    maxConditionLength: definition.conditions.maxLength,
  };
}

function publicRubricFields(test) {
  if (!test.rubricVersion) return {};
  return {
    rubricVersion: test.rubricVersion,
    conditions: test.conditions,
    blockBelowMinimum: test.blockBelowMinimum,
    wordCountPolicy: wordCountPolicy(test),
    ...(test.showRubricToStudents ? {
      rubricView: buildRubricView(test, { withPoints: test.showRubricPointsToStudents }),
    } : {}),
  };
}

module.exports = {
  currentRubricVersion, definitionFor, normalizeVersionedRubric, countVersionedWords,
  scaleRubricScore, accuracyResult, accuracyMaxErrors, wordCountPolicy, assessWordCount,
  assessConditions, buildRubricView, rubricCatalog, publicRubricFields,
};
