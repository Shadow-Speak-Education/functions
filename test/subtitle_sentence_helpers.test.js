"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildValidatedJapaneseSubtitleJson,
  canonicalSubtitleSegments,
  findChunkWordOverlap,
  repairChunkBoundaryText,
  segmentRecognitionIntoSentences,
  splitPunctuatedText,
} = require("../subtitle_sentence_helpers");

function timedWords(values, pauses = {}) {
  let cursor = 0;
  return values.map((word, index) => {
    cursor += pauses[index] || 0;
    const value = { word, start: cursor, end: cursor + 0.3 };
    cursor += 0.35;
    return value;
  });
}

test("splits recognized punctuation into sentence-timed segments", () => {
  const words = timedWords([
    "Mary", "found", "fossils", "She", "changed", "science",
  ]);
  const result = segmentRecognitionIntoSentences({
    text: "Mary found fossils. She changed science.",
    segments: [{ text: "Mary found fossils. She changed science.", words }],
  });

  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].text, "Mary found fossils.");
  assert.deepEqual(result.segments[0].words.map((word) => word.word), [
    "Mary", "found", "fossils",
  ]);
  assert.equal(result.segments[1].text, "She changed science.");
  assert.equal(result.sentenceSegments.length, 2);
});

test("adds a final period without changing recognized words", () => {
  const words = timedWords(["This", "is", "a", "lesson"]);
  const result = segmentRecognitionIntoSentences({
    text: "This is a lesson",
    segments: [{ text: "This is a lesson", words }],
  });

  assert.equal(result.text, "This is a lesson.");
  assert.deepEqual(result.segments[0].words, words);
});

test("uses a clear speech pause when punctuation is missing", () => {
  const words = timedWords(
    ["First", "sentence", "Second", "sentence"],
    { 2: 0.8 }
  );
  const result = segmentRecognitionIntoSentences({
    text: "First sentence Second sentence",
    segments: [{ text: "First sentence Second sentence", words }],
  });

  assert.deepEqual(result.segments.map((segment) => segment.text), [
    "First sentence.",
    "Second sentence.",
  ]);
  assert.equal(result.segments[0].end, words[1].end);
  assert.equal(result.segments[1].start, words[2].start);
});

test("sentence splitter keeps question and quotation punctuation", () => {
  assert.deepEqual(splitPunctuatedText('What happened? "It worked!"'), [
    "What happened?",
    '"It worked!"',
  ]);
});

test("detects repeated recognition words at a chunk seam", () => {
  const previous = timedWords(["in", "two", "thousand", "twenty"]);
  const current = timedWords(["twenty", "two", "near", "that"]);
  assert.equal(findChunkWordOverlap(previous, current), 1);
});

test("repairs a year cut at the short-audio chunk boundary", () => {
  assert.deepEqual(
    repairChunkBoundaryText(
      "Thousands visit every year. In 2020.",
      "22 Near that coast, a statue was put up.",
      1
    ),
    {
      previousText: "Thousands visit every year. In",
      currentText: "2022, near that coast, a statue was put up.",
    }
  );
});

test("creates one sentence segment per English sentence after seam repair", () => {
  const words = timedWords([
    "thousands", "visit", "every", "year", "in", "two", "thousand",
    "twenty", "two", "near", "that", "coast", "a", "statue", "was",
    "put", "up",
  ]);
  const result = segmentRecognitionIntoSentences({
    text: "Thousands visit every year. In 2022, near that coast, a statue was put up.",
    segments: [{
      text: "Thousands visit every year. In 2022, near that coast, a statue was put up.",
      words,
    }],
  });
  assert.deepEqual(result.segments.map((segment) => segment.text), [
    "Thousands visit every year.",
    "In 2022, near that coast, a statue was put up.",
  ]);
});

test("splits every Azure chunk into sentence-level JSON segments", () => {
  const firstWords = timedWords([
    "part", "one", "thomas", "is", "blue", "he", "appeared", "first",
  ]);
  const secondWords = timedWords([
    "who", "are", "they", "they", "worked", "together",
  ]).map((word) => ({
    ...word,
    start: word.start + 55,
    end: word.end + 55,
  }));
  const result = segmentRecognitionIntoSentences({
    text: "Part 1. Thomas is blue. He appeared first. Who are they? They worked together!",
    segments: [
      {
        id: 0,
        text: "Part 1. Thomas is blue. He appeared first.",
        words: firstWords,
      },
      {
        id: 1,
        text: "Who are they? They worked together!",
        words: secondWords,
      },
    ],
  });

  assert.equal(result.segments.length, 5);
  assert.deepEqual(result.segments.map((segment) => segment.text), [
    "Part 1.",
    "Thomas is blue.",
    "He appeared first.",
    "Who are they?",
    "They worked together!",
  ]);
  assert.deepEqual(
    result.sentenceSegments.map(({ id, start, end, text }) => ({
      id, start, end, text,
    })),
    result.segments.map(({ id, start, end, text }) => ({
      id, start, end, text,
    }))
  );
});

test("aligns sentence words by content without leaking the next sentence", () => {
  const words = timedWords([
    "the", "fossils", "progress", "despite", "this", "she", "continued",
    "scientists", "often", "worked",
  ]);
  const result = segmentRecognitionIntoSentences({
    text: "The fossils progress. Despite this, she continued. Scientists often worked.",
    segments: [{
      text: "The fossils progress. Despite this, she continued. Scientists often worked.",
      words,
    }],
  });
  assert.deepEqual(result.segments.map((segment) => segment.words.map((word) => word.word)), [
    ["the", "fossils", "progress"],
    ["despite", "this", "she", "continued"],
    ["scientists", "often", "worked"],
  ]);
});

test("aligns numeric display forms with spoken word timings", () => {
  const words = timedWords([
    "in", "two", "thousand", "twenty", "two", "near", "the", "coast",
    "about", "one", "hundred", "eighty", "years", "later",
  ]);
  const result = segmentRecognitionIntoSentences({
    text: "In 2022, near the coast. About 180 years later.",
    segments: [{
      text: "In 2022, near the coast. About 180 years later.",
      words,
    }],
  });
  assert.deepEqual(result.segments[0].words.map((word) => word.word), [
    "in", "two", "thousand", "twenty", "two", "near", "the", "coast",
  ]);
  assert.deepEqual(result.segments[1].words.map((word) => word.word), [
    "about", "one", "hundred", "eighty", "years", "later",
  ]);
});

test("uses sentenceSegments as the canonical Japanese translation boundary", () => {
  const source = {
    segments: [{ id: "chunk", start: 0, end: 10, text: "One. Two." }],
    sentenceSegments: [
      { id: 0, start: 0, end: 4, text: "One." },
      { id: 1, start: 5, end: 10, text: "Two." },
    ],
  };
  const canonical = canonicalSubtitleSegments(source);
  assert.equal(canonical.kind, "sentenceSegments");
  assert.equal(canonical.segments.length, 2);
});

test("validates and restores Japanese subtitles by id rather than response order", () => {
  const source = {
    sentenceSegments: [
      { id: 0, start: 0, end: 4, text: "One." },
      { id: 1, start: 5, end: 10, text: "Two." },
    ],
  };
  const result = buildValidatedJapaneseSubtitleJson(source, {
    segments: [
      { id: 1, start: 5, end: 10, text: "二。" },
      { id: 0, start: 0, end: 4, text: "一。" },
    ],
  });
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.sourceSegmentType, "sentenceSegments");
  assert.equal(result.timeUnit, "seconds");
  assert.deepEqual(result.segments.map((segment) => segment.text), ["一。", "二。"]);
});

test("rejects Japanese subtitle count, id, and timing drift", () => {
  const source = {
    segments: [
      { id: 0, start: 0, end: 4, text: "One." },
      { id: 1, start: 5, end: 10, text: "Two." },
    ],
  };
  assert.throws(
    () => buildValidatedJapaneseSubtitleJson(source, {
      segments: [{ id: 0, start: 0, end: 4, text: "一。" }],
    }),
    /count mismatch/
  );
  assert.throws(
    () => buildValidatedJapaneseSubtitleJson(source, {
      segments: [
        { id: 0, start: 0, end: 4, text: "一。" },
        { id: 2, start: 5, end: 10, text: "二。" },
      ],
    }),
    /Missing Japanese subtitle id/
  );
  assert.throws(
    () => buildValidatedJapaneseSubtitleJson(source, {
      segments: [
        { id: 0, start: 0, end: 4, text: "一。" },
        { id: 1, start: 5.5, end: 10, text: "二。" },
      ],
    }),
    /timing mismatch/
  );
});
