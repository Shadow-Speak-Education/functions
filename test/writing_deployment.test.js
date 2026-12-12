"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
process.env.FIREBASE_CONFIG = JSON.stringify({
  projectId: "demo-writing-source",
  storageBucket: "demo-writing-source.appspot.com",
});
const exported = require("../index.js");

test("the deployed source loads and exposes all versioned Writing callables", () => {
  const names = [
    "listWritingPerformanceTests",
    "submitWritingPerformanceTest",
    "createWritingPerformanceTestForTeacher",
    "getWritingRubricForTeacher",
    "listWritingPerformanceTestsForTeacher",
    "listOwnWritingTaskDraftsForTeacher",
    "listWritingTaskTemplatesForTeacher",
    "saveWritingTaskTemplateForTeacher",
    "copyWritingPerformanceTestForTeacher",
    "listWritingPerformanceSubmissionsForTeacher",
    "getWritingPerformanceSubmissionForTeacher",
    "saveWritingPerformanceReviewForTeacher",
    "saveWritingPerformanceQuickEvaluationForTeacher",
  ];
  for (const name of names) {
    assert.equal(typeof exported[name], "function", name);
    const endpoint = exported[name].__endpoint;
    assert.equal(endpoint.platform, "gcfv2", name);
    assert.deepEqual(endpoint.region, ["asia-northeast1"], name);
    assert.ok(endpoint.callableTrigger, name);
  }
});
