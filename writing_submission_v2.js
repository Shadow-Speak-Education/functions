"use strict";

const { FieldValue } = require("firebase-admin/firestore");
const { randomUUID } = require("node:crypto");
const { WritingFunctionError } = require("./writing_helpers");
const { scoreWritingV2, polishWritingV2 } = require("./writing_scoring_v2");
const { definitionFor, countVersionedWords } = require("./writing_rubric");

const retryAfterMs = 5 * 60 * 1000;
const docId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stamp = () => FieldValue.serverTimestamp();
const badRequest = message => new WritingFunctionError("invalid-argument", message);

function requestIdFor(data, session) {
  if (data?.submissionId == null) return null;
  if (typeof data.submissionId !== "string" || !docId.test(data.submissionId) ||
      data.schoolId !== session.schoolId || data.studentId !== session.studentInternalUid) {
    throw badRequest("提出者と送信データが一致しません。");
  }
  return data.submissionId.toLowerCase();
}

function copyNewFields(saved) {
  return {
    writingScoringVersion: saved.writingScoringVersion || null,
    optionalCorrections: saved.optionalCorrections || [],
    polishedText: saved.polishedText || "",
  };
}

function responseFor(saved, test) {
  const show = test.showEvaluationToStudents && test.showProvisionalEvaluationToStudents;
  return {
    submitted: true,
    scoringStatus: saved.scoringStatus,
    wordCount: saved.wordCount,
    aiScores: show ? saved.aiScores || null : null,
    aiTotalScore: show ? saved.aiTotalScore ?? null : null,
    aiFeedback: show ? saved.aiFeedback || "" : "",
    minimalCorrectedText: saved.minimalCorrectedText || "",
    corrections: saved.corrections || [],
    practiceCorrections: saved.practiceCorrections || [],
    rewriteSegments: saved.rewriteSegments || [],
    fullTextReviewRequired: saved.fullTextReviewRequired === true,
    deductions: show ? saved.deductions || [] : [],
    strengths: show ? saved.strengths || [] : [],
    suggestions: show ? saved.suggestions || [] : [],
    ...copyNewFields(saved),
    ...(saved.rubricVersion ? {
      rubricVersion: saved.rubricVersion, rubricTotalPoints: saved.rubricTotalPoints,
    } : {}),
  };
}

function matchesScope(saved, { session, classId, testId }) {
  return saved &&
    (!saved.schoolId || saved.schoolId === session.schoolId) &&
    (!saved.studentId || saved.studentId === session.studentInternalUid) &&
    (!saved.classId || saved.classId === classId) &&
    (!saved.testId || saved.testId === testId);
}

async function loadPolishedWriting({
  db, testRef, submissionRef, evaluationRef, session, classId, testId,
  requestId, retry, validateTest, apiKey, fetchImpl, now, polish,
}) {
  const scope = { session, classId, testId };
  const claimToken = randomUUID();
  const claim = await db.runTransaction(async tx => {
    const [testDoc, submission, evaluation] = await Promise.all([
      tx.get(testRef), tx.get(submissionRef), evaluationRef ? tx.get(evaluationRef) : null,
    ]);
    const saved = submission.data();
    if (!testDoc.exists || !matchesScope(saved, scope) ||
        (requestId && requestId !== saved.submissionId)) {
      throw new WritingFunctionError("not-found", "対象の提出が見つかりません。");
    }
    const test = validateTest(testDoc.data());
    const teacherReviewed = Number.isFinite(saved.teacherTotalScore) ||
      Number.isFinite(evaluation?.data()?.finalScore);
    if (!test.showEvaluationToStudents ||
        (!test.showProvisionalEvaluationToStudents && !teacherReviewed)) {
      throw new WritingFunctionError("permission-denied", "この課題の添削結果はまだ公開されていません。");
    }
    if (saved.scoringStatus !== "completed" || !saved.wordCount) {
      throw new WritingFunctionError("failed-precondition", "採点が完了してから表示できます。");
    }
    if (saved.polishedText) {
      return { response: { polishStatus: "completed", polishedText: saved.polishedText } };
    }
    const stillProcessing = saved.polishStatus === "processing" &&
      now() - saved.polishStartedAt < retryAfterMs;
    if (stillProcessing) return { response: { polishStatus: "processing", polishedText: "" } };
    // A network error or timeout does not trigger automatic paid requests.
    if (saved.polishStatus && !retry) {
      return { response: { polishStatus: "failed", polishedText: "" } };
    }
    if (!apiKey) throw new WritingFunctionError("failed-precondition", "改善例を生成できません。");
    const text = saved.minimalCorrectedText || saved.submittedText;
    if (!text) throw new WritingFunctionError("failed-precondition", "対象の英文がありません。");
    tx.update(submissionRef, {
      polishStatus: "processing", polishClaim: claimToken, polishStartedAt: now(),
    });
    return { text };
  });
  if (claim.response) return claim.response;
  let polishedText = "";
  try {
    polishedText = await polish({ text: claim.text, apiKey, fetchImpl });
  } catch (_) {
    // Improvement is optional. The saved text, feedback and scores survive.
  }
  const polishStatus = polishedText ? "completed" : "failed";
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(submissionRef);
    const saved = snapshot.data();
    if (!matchesScope(saved, scope) || saved.polishClaim !== claimToken ||
        saved.polishStatus !== "processing") {
      throw new WritingFunctionError("failed-precondition", "対象の提出が変更されました。");
    }
    tx.update(submissionRef, { polishedText, polishStatus, updatedAt: stamp() });
    return { polishedText, polishStatus };
  });
}

/** Keep the historical student-based document path. Claim a request atomically
 * within that path so old clients and teacher reports still find the record. */
async function submitWritingV2({
  db, testRef, submissionRef, evaluationRef, session, classId, testId, data, text, wordCount,
  validateTest, apiKey, fetchImpl, now = Date.now, evaluator = scoreWritingV2,
  polish = polishWritingV2,
}) {
  const requestId = requestIdFor(data, session);
  if (data?.polish === true) {
    return loadPolishedWriting({
      db, testRef, submissionRef, evaluationRef, session, classId, testId, requestId,
      retry: data.retryPolish === true, validateTest, apiKey, fetchImpl, now, polish,
    });
  }
  const id = requestId || "legacy";
  const claimToken = randomUUID();
  const reserved = await db.runTransaction(async tx => {
    const [testDoc, current] = await Promise.all([tx.get(testRef), tx.get(submissionRef)]);
    if (!testDoc.exists) throw new WritingFunctionError("not-found", "課題が見つかりません。");
    const test = validateTest(testDoc.data());
    if (current.exists) {
      const saved = current.data();
      if ((saved.submissionId || "legacy") !== id ||
          !matchesScope(saved, { session, classId, testId }) || saved.submittedText !== text) {
        throw new WritingFunctionError("already-exists", "この課題は提出済みです。");
      }
      return { test, saved };
    }
    if (testDoc.data().isActive !== true) {
      throw new WritingFunctionError("not-found", "公開中の課題が見つかりません。");
    }
    const count = test.rubricVersion
      ? countVersionedWords(text, definitionFor(test.rubricVersion)) : wordCount;
    if (test.rubricVersion && count > 700) throw badRequest("提出英文が不正です。");
    if (test.blockBelowMinimum && test.minWords != null && count < test.minWords) {
      throw new WritingFunctionError("failed-precondition", `最低${test.minWords}語に届いていません。`);
    }
    const saved = {
      submissionId: id, testId, schoolId: session.schoolId, classId,
      studentId: session.studentInternalUid, submittedText: text, wordCount: count,
      submittedAt: stamp(), status: "submitted", scoringStatus: "pending",
      scoringGeneration: 0, testSnapshot: test, format: "writing_v2",
      ...(test.rubricVersion ? {
        rubricVersion: test.rubricVersion, rubricTotalPoints: test.totalPoints,
      } : {}),
    };
    tx.create(submissionRef, saved);
    return { test, saved };
  });
  const claim = await db.runTransaction(async tx => {
    const snapshot = await tx.get(submissionRef);
    const saved = snapshot.data();
    if (!saved || (saved.submissionId || "legacy") !== id) {
      throw new WritingFunctionError("failed-precondition", "提出を確認できません。");
    }
    // Historical records are never regraded or modified.
    if (!saved.submissionId || saved.scoringStatus === "completed" || saved.scoringStatus === "failed") {
      return { saved };
    }
    const generation = (saved.scoringGeneration || 0) + 1;
    if (saved.scoringStatus === "processing" && now() - saved.processingSince < retryAfterMs) {
      return { saved };
    }
    if (generation > 2) {
      tx.update(submissionRef, { scoringStatus: "failed", updatedAt: stamp() });
      return { saved: { ...saved, scoringStatus: "failed" } };
    }
    const since = now();
    tx.update(submissionRef, { scoringStatus: "processing", scoringClaim: claimToken,
      processingSince: since, scoringGeneration: generation, updatedAt: stamp() });
    return { saved, generation };
  });
  if (!claim.generation) return responseFor(claim.saved, reserved.test);

  const began = now();
  let score;
  try {
    score = await evaluator({
      test: claim.saved.testSnapshot || reserved.test,
      text: claim.saved.submittedText, apiKey, fetchImpl,
    });
  } catch (_) {
    const state = claim.generation === 2 ? "failed" : "processing";
    await db.runTransaction(async tx => {
      const snapshot = await tx.get(submissionRef);
      const saved = snapshot.data();
      if (saved?.submissionId === id && saved.scoringClaim === claimToken &&
          saved.scoringStatus === "processing") {
        tx.update(submissionRef, { scoringStatus: state, scoringFailedAt: stamp(), updatedAt: stamp() });
      }
    });
    console.info("[WRITING_V2_TIMING]", { stage: "score_failed", ms: now() - began });
    return responseFor({ ...claim.saved, scoringStatus: state }, reserved.test);
  }

  const beforeSave = now();
  const completed = await db.runTransaction(async tx => {
    const snapshot = await tx.get(submissionRef);
    const saved = snapshot.data();
    if (!saved || saved.submissionId !== id) {
      throw new WritingFunctionError("failed-precondition", "提出を確認できません。");
    }
    if (saved.scoringStatus !== "processing" || saved.scoringClaim !== claimToken) {
      return saved;
    }
    tx.update(submissionRef, { ...score, scoringStatus: "completed",
      aiScoredAt: stamp(), updatedAt: stamp() });
    return { ...saved, ...score, scoringStatus: "completed" };
  });
  console.info("[WRITING_V2_TIMING]", { stage: "save", ms: now() - beforeSave });
  console.info("[WRITING_V2_TIMING]", { stage: "end_to_end", ms: now() - began });
  return responseFor(completed, reserved.test);
}

module.exports = { submitWritingV2, copyNewFields, retryAfterMs };
