"use strict";

const assert = require("assert");
const {
  MAX_TEXT_LENGTH,
  OriginalMaterialTtsError,
  createSubtitle,
  generateOriginalMaterialTts,
  isPunctuationOnlyBoundary,
  requireTeacherForSchool,
  validateInput,
} = require("../original_material_tts");

  for (const token of [",", ".", "?", "!", ":", ";", '"', "'", "“”", "()"] ) {
  assert.strictEqual(isPunctuationOnlyBoundary(token), true, token);
}
for (const token of ["weekend", "owner?", "Wait!", "don't", "１２３"]) {
  assert.strictEqual(isPunctuationOnlyBoundary(token), false, token);
}

function rejects(code, callback) {
  assert.throws(callback, (error) =>
    error instanceof OriginalMaterialTtsError && error.code === code);
}

assert.deepStrictEqual(validateInput({
  schoolId: "school-a",
  text: "Hello. How are you?",
  voice: "voice1",
  speed: 1.0,
}), {
  schoolId: "school-a",
  text: "Hello. How are you?",
  voice: "voice1",
  voiceName: "en-US-JennyNeural",
  speed: 1,
});
rejects("invalid-argument", () => validateInput({ schoolId: "school-a", text: "" }));
rejects("invalid-argument", () => validateInput({
  schoolId: "school-a", text: "a".repeat(MAX_TEXT_LENGTH + 1),
}));
rejects("invalid-argument", () => validateInput({
  schoolId: "school-a", text: "Hello", voice: "invalid",
}));
rejects("invalid-argument", () => validateInput({
  schoolId: "school-a", text: "Hello", speed: 1.5,
}));

const subtitle = createSubtitle("Hello world. How are you?", [
  { word: "Hello", start: 0.1, end: 0.4, textOffset: 100, wordLength: 5 },
  { word: "world", start: 0.5, end: 0.9, textOffset: 106, wordLength: 5 },
  { word: "How", start: 1.1, end: 1.3, textOffset: 113, wordLength: 3 },
  { word: "are", start: 1.4, end: 1.6, textOffset: 117, wordLength: 3 },
  { word: "you", start: 1.7, end: 2.0, textOffset: 121, wordLength: 3 },
], 2100);
assert.strictEqual(subtitle.text, "Hello world. How are you?");
assert.strictEqual(subtitle.segments.length, 2);
assert.deepStrictEqual(subtitle.segments.map((segment) => segment.text), [
  "Hello world.", "How are you?",
]);
assert.deepStrictEqual(subtitle.segments.map((segment) => segment.words.length), [2, 3]);
assert.deepStrictEqual(
  subtitle.segments.flatMap((segment) => segment.words.map((word) => word.textOffset)),
  [0, 6, 13, 17, 21],
);

const punctuationSubtitle = createSubtitle(
  "Last weekend, Where was its owner? Nobody came. Wait!",
  [
    { word: "Last", start: 0.0, end: 0.2 },
    { word: "weekend", start: 0.2, end: 0.5 },
    { word: ",", start: 0.5, end: 0.5 },
    { word: "Where", start: 0.6, end: 0.8 },
    { word: "was", start: 0.8, end: 0.9 },
    { word: "its", start: 0.9, end: 1.0 },
    { word: "owner", start: 1.0, end: 1.2 },
    { word: "?", start: 1.2, end: 1.2 },
    { word: "Nobody", start: 1.3, end: 1.5 },
    { word: "came", start: 1.5, end: 1.7 },
    { word: ".", start: 1.7, end: 1.7 },
    { word: "Wait", start: 1.8, end: 2.0 },
    { word: "!", start: 2.0, end: 2.0 },
  ],
  2100,
);
assert.strictEqual(punctuationSubtitle.text,
  "Last weekend, Where was its owner? Nobody came. Wait!");
assert.deepStrictEqual(
  punctuationSubtitle.segments.flatMap((segment) =>
    segment.words.map((word) => word.word)),
  ["Last", "weekend", "Where", "was", "its", "owner", "Nobody", "came", "Wait"],
);

const quotedSubtitle = createSubtitle(
  'I said, “Yes!” That’s too early!',
  [
    { word: 'I', start: 0, end: 0.1 },
    { word: 'said', start: 0.1, end: 0.2 },
    { word: '“Yes', start: 0.2, end: 0.3 },
    { word: '!', start: 0.3, end: 0.31 },
    { word: '”', start: 0.31, end: 0.32 },
    { word: 'That’s', start: 0.4, end: 0.5 },
    { word: 'too', start: 0.5, end: 0.6 },
    { word: 'early', start: 0.6, end: 0.7 },
    { word: '!', start: 0.7, end: 0.71 },
  ],
  710,
);
assert.deepStrictEqual(
  quotedSubtitle.segments.map((segment) => segment.text),
  ['I said, “Yes!”', 'That’s too early!'],
);
assert.strictEqual(
  quotedSubtitle.segments.some((segment) =>
    isPunctuationOnlyBoundary(segment.text)),
  false,
);

const abbreviationSubtitle = createSubtitle(
  'At 10:30 a.m., we entered the room. Dr. Smith welcomed us.',
  [
    { word: 'At', start: 0, end: 0.1 },
    { word: '10:30', start: 0.1, end: 0.2 },
    { word: 'a.m.', start: 0.2, end: 0.3 },
    { word: 'we', start: 0.3, end: 0.4 },
    { word: 'entered', start: 0.4, end: 0.5 },
    { word: 'the', start: 0.5, end: 0.6 },
    { word: 'room', start: 0.6, end: 0.7 },
    { word: 'Dr.', start: 0.8, end: 0.9 },
    { word: 'Smith', start: 0.9, end: 1.0 },
    { word: 'welcomed', start: 1.0, end: 1.1 },
    { word: 'us', start: 1.1, end: 1.2 },
  ],
  1200,
);
assert.deepStrictEqual(
  abbreviationSubtitle.segments.map((segment) => segment.text),
  ['At 10:30 a.m., we entered the room.', 'Dr. Smith welcomed us.'],
);

console.log("All original material TTS tests passed.");

(async () => {
  const doc = (exists, data) => ({ exists, data: () => data });
  const fakeDb = {
    collection(name) {
      return {
        doc(id) {
          if (name === "teacherSessions") {
            return { get: async () => doc(true, {
              active: true,
              role: "teacher",
              schoolId: "school-a",
              teacherId: "teacher-a",
              expiresAt: { toMillis: () => Date.now() + 60000 },
            }) };
          }
          assert.strictEqual(name, "schools");
          assert.strictEqual(id, "school-a");
          return {
            collection: () => ({ doc: () => ({ get: async () => doc(true, { active: true }) }) }),
          };
        },
      };
    },
  };
  await assert.rejects(
    () => requireTeacherForSchool({ db: fakeDb, authUid: null, schoolId: "school-a" }),
    (error) => error.code === "unauthenticated",
  );
  await assert.rejects(
    () => requireTeacherForSchool({ db: fakeDb, authUid: "uid-a", schoolId: "school-b" }),
    (error) => error.code === "permission-denied",
  );
  const actor = await requireTeacherForSchool({
    db: fakeDb, authUid: "uid-a", schoolId: "school-a",
  });
  assert.deepStrictEqual(actor, { teacherId: "teacher-a" });

  const emptyBucket = {
    file() {
      return { exists: async () => [false] };
    },
  };
  await assert.rejects(
    () => generateOriginalMaterialTts({
      db: fakeDb,
      bucket: emptyBucket,
      authUid: "uid-a",
      data: { schoolId: "school-a", text: "Hello.", voice: "voice1", speed: 1 },
      key: "test-key",
      region: "test-region",
      synthesizeFn: async () => { throw new Error("provider unavailable"); },
    }),
    /provider unavailable/,
  );
  console.log("All original material TTS authorization tests passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
