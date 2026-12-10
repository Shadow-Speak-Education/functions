"use strict";

const TERMINAL_PUNCTUATION = /[.!?][\"'\u2019\u201d)]*$/;
const PAUSE_BOUNDARY_SECONDS = 0.65;
const MAX_WORDS_WITHOUT_BOUNDARY = 28;

function normalizeSpace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function ensureTerminalPunctuation(text) {
  const normalized = normalizeSpace(text);
  if (!normalized || TERMINAL_PUNCTUATION.test(normalized)) return normalized;
  return `${normalized}.`;
}

function splitPunctuatedText(text) {
  const normalized = normalizeSpace(text);
  if (!normalized) return [];
  const matches = normalized.match(/[^.!?]+(?:[.!?]+[\"'\u2019\u201d)]*|$)/g);
  return (matches || [normalized])
    .map((sentence) => ensureTerminalPunctuation(sentence))
    .filter(Boolean);
}

function wordText(word) {
  return normalizeSpace(word?.word);
}

function normalizeSttWord(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9']/g, "");
}

function findChunkWordOverlap(previousWords, currentWords, maxWords = 8) {
  const limit = Math.min(maxWords, previousWords.length, currentWords.length);
  for (let size = limit; size >= 1; size -= 1) {
    const previousTail = previousWords
      .slice(previousWords.length - size)
      .map((word) => normalizeSttWord(word.word));
    const currentHead = currentWords
      .slice(0, size)
      .map((word) => normalizeSttWord(word.word));
    if (
      previousTail.every(Boolean) &&
      previousTail.every((word, index) => word === currentHead[index])
    ) {
      return size;
    }
  }
  return 0;
}

function repairChunkBoundaryText(previousText, currentText, overlapWords) {
  let before = normalizeSpace(previousText);
  let after = normalizeSpace(currentText);
  if (!overlapWords) return { previousText: before, currentText: after };

  const yearTail = before.match(/\b((?:19|20)\d{2})[.!?]?$/);
  const yearHead = after.match(/^(\d{2})(?:\b|\s)/);
  if (yearTail && yearHead && yearTail[1].endsWith("0")) {
    const repairedYear = `${yearTail[1].slice(0, -1)}${yearHead[1].slice(-1)}`;
    before = before.slice(0, yearTail.index).trimEnd();
    after = after.slice(yearHead[0].length).trimStart();
    const continued = after
      ? `${after[0].toLowerCase()}${after.slice(1)}`
      : "";
    return {
      previousText: before,
      currentText: `${repairedYear}${continued ? `, ${continued}` : ""}`,
    };
  }

  return { previousText: before, currentText: after };
}

function buildPauseGroups(words) {
  const groups = [];
  let current = [];

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!wordText(word)) continue;
    current.push(word);

    const next = words[index + 1];
    const pause = next
      ? Number(next.start || 0) - Number(word.end || word.start || 0)
      : 0;
    if (
      !next ||
      pause >= PAUSE_BOUNDARY_SECONDS ||
      current.length >= MAX_WORDS_WITHOUT_BOUNDARY
    ) {
      groups.push(current);
      current = [];
    }
  }

  if (current.length) groups.push(current);
  return groups;
}

function numberToEnglish(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 9999) return value;
  const small = [
    "zero", "one", "two", "three", "four", "five", "six", "seven",
    "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
    "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  ];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  if (number < 20) return small[number];
  if (number < 100) return `${tens[Math.floor(number / 10)]}${number % 10 ? ` ${small[number % 10]}` : ""}`;
  if (number < 1000) {
    return `${small[Math.floor(number / 100)]} hundred${number % 100 ? ` ${numberToEnglish(number % 100)}` : ""}`;
  }
  return `${small[Math.floor(number / 1000)]} thousand${number % 1000 ? ` ${numberToEnglish(number % 1000)}` : ""}`;
}

function normalizeAlignmentText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\b\d{1,4}\b/g, (number) => numberToEnglish(number))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function distributeWordsBySentence(sentences, words) {
  if (!sentences.length || !words.length) return [];

  const groups = [];
  let cursor = 0;
  for (let index = 0; index < sentences.length; index += 1) {
    if (index === sentences.length - 1) {
      groups.push(words.slice(cursor));
      break;
    }

    const target = normalizeAlignmentText(sentences[index]);
    const maxEnd = words.length - (sentences.length - index - 1);
    let candidate = "";
    let bestEnd = cursor + 1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let end = cursor + 1; end <= maxEnd; end += 1) {
      candidate += normalizeAlignmentText(wordText(words[end - 1]));
      const distance = editDistance(target, candidate);
      const score = distance / Math.max(target.length, candidate.length, 1);
      if (score < bestScore) {
        bestScore = score;
        bestEnd = end;
      }
      if (distance === 0) break;
      if (candidate.length > target.length * 1.6 + 12) break;
    }
    groups.push(words.slice(cursor, bestEnd));
    cursor = bestEnd;
  }
  return groups;
}

function segmentRecognitionIntoSentences(formatted) {
  const sourceSegments = Array.isArray(formatted?.segments)
    ? formatted.segments
    : [];
  const sentenceSegments = [];

  for (const source of sourceSegments) {
    const words = Array.isArray(source?.words)
      ? source.words.filter((word) => wordText(word))
      : [];
    if (!words.length) continue;

    const punctuated = splitPunctuatedText(source?.text);
    const hasRecognizedBoundaries = punctuated.length > 1;
    let groups;
    let texts;

    if (hasRecognizedBoundaries) {
      groups = distributeWordsBySentence(punctuated, words);
      texts = punctuated;
    } else {
      groups = buildPauseGroups(words);
      if (groups.length === 1 && punctuated.length === 1) {
        texts = punctuated;
      } else {
        texts = groups.map((group) =>
          ensureTerminalPunctuation(group.map(wordText).join(" "))
        );
      }
    }

    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (!group.length) continue;
      sentenceSegments.push({
        id: sentenceSegments.length,
        start: Number(group[0].start || 0),
        end: Number(group[group.length - 1].end || group[group.length - 1].start || 0),
        text: texts[index] || ensureTerminalPunctuation(group.map(wordText).join(" ")),
        words: group,
      });
    }
  }

  if (!sentenceSegments.length) return formatted;
  return {
    ...formatted,
    text: sentenceSegments.map((segment) => segment.text).join(" "),
    segments: sentenceSegments,
    sentenceSegments: sentenceSegments.map(({ id, start, end, text }) => ({
      id,
      start,
      end,
      text,
    })),
  };
}

function canonicalSubtitleSegments(source) {
  const sentenceSegments = Array.isArray(source?.sentenceSegments)
    ? source.sentenceSegments
    : [];
  if (sentenceSegments.length) {
    return { kind: "sentenceSegments", segments: sentenceSegments };
  }

  const segments = Array.isArray(source?.segments) ? source.segments : [];
  return { kind: "segments", segments };
}

function buildValidatedJapaneseSubtitleJson(source, translated) {
  const canonical = canonicalSubtitleSegments(source);
  if (!canonical.segments.length) {
    throw new Error("No canonical English subtitle segments");
  }

  const translatedSegments = Array.isArray(translated?.segments)
    ? translated.segments
    : [];
  if (translatedSegments.length !== canonical.segments.length) {
    throw new Error(
      `Japanese subtitle segment count mismatch: expected=${canonical.segments.length} actual=${translatedSegments.length}`
    );
  }

  const byId = new Map();
  for (const segment of translatedSegments) {
    const id = String(segment?.id ?? "");
    if (!id || byId.has(id)) {
      throw new Error(`Invalid or duplicate Japanese subtitle id: ${id || "(empty)"}`);
    }
    byId.set(id, segment);
  }

  const segments = canonical.segments.map((sourceSegment, index) => {
    const sourceId = String(sourceSegment?.id ?? index);
    const translatedSegment = byId.get(sourceId);
    if (!translatedSegment) {
      throw new Error(`Missing Japanese subtitle id: ${sourceId}`);
    }

    const sourceStart = Number(sourceSegment?.start);
    const sourceEnd = Number(sourceSegment?.end);
    const translatedStart = Number(translatedSegment?.start);
    const translatedEnd = Number(translatedSegment?.end);
    if (
      !Number.isFinite(sourceStart) ||
      !Number.isFinite(sourceEnd) ||
      sourceEnd <= sourceStart
    ) {
      throw new Error(`Invalid English subtitle timing for id: ${sourceId}`);
    }
    if (
      !Number.isFinite(translatedStart) ||
      !Number.isFinite(translatedEnd) ||
      Math.abs(translatedStart - sourceStart) > 0.02 ||
      Math.abs(translatedEnd - sourceEnd) > 0.02
    ) {
      throw new Error(`Japanese subtitle timing mismatch for id: ${sourceId}`);
    }

    const text = normalizeSpace(translatedSegment?.text);
    if (!text) {
      throw new Error(`Empty Japanese subtitle text for id: ${sourceId}`);
    }

    return {
      id: sourceSegment?.id ?? index,
      start: sourceStart,
      end: sourceEnd,
      text,
    };
  });

  return {
    language: "ja",
    schemaVersion: 2,
    sourceSegmentType: canonical.kind,
    timeUnit: source?.timeUnit || source?.timestampUnit || "seconds",
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

module.exports = {
  buildValidatedJapaneseSubtitleJson,
  canonicalSubtitleSegments,
  ensureTerminalPunctuation,
  findChunkWordOverlap,
  repairChunkBoundaryText,
  segmentRecognitionIntoSentences,
  splitPunctuatedText,
};
