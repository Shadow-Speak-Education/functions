"use strict";

const crypto = require("crypto");
const sdk = require("microsoft-cognitiveservices-speech-sdk");

const MAX_TEXT_LENGTH = 5000;
const VOICES = Object.freeze({
  voice1: "en-US-JennyNeural",
  voice2: "en-US-GuyNeural",
});
const SPEEDS = new Set([0.8, 0.9, 1.0, 1.1, 1.2]);

class OriginalMaterialTtsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function validateInput(data) {
  const schoolId = String(data?.schoolId || "").trim();
  const text = String(data?.text || "").replace(/\r\n?/g, "\n").trim();
  const voice = String(data?.voice || "voice1").trim();
  const speed = Number(data?.speed ?? 1.0);
  if (!schoolId || schoolId.includes("/") || schoolId.length > 160) {
    throw new OriginalMaterialTtsError("invalid-argument", "学校情報が不正です。");
  }
  if (!text) {
    throw new OriginalMaterialTtsError("invalid-argument", "英文を入力してください。");
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new OriginalMaterialTtsError(
      "invalid-argument",
      `英文は${MAX_TEXT_LENGTH}文字以内で入力してください。`,
    );
  }
  if (!Object.hasOwn(VOICES, voice)) {
    throw new OriginalMaterialTtsError("invalid-argument", "選択された音声は利用できません。");
  }
  if (!SPEEDS.has(speed)) {
    throw new OriginalMaterialTtsError("invalid-argument", "選択された速度は利用できません。");
  }
  return { schoolId, text, voice, voiceName: VOICES[voice], speed };
}

async function requireTeacherForSchool({ db, authUid, schoolId, now = Date.now() }) {
  if (!authUid) {
    throw new OriginalMaterialTtsError("unauthenticated", "ログインが必要です。");
  }
  const sessionSnap = await db.collection("teacherSessions").doc(authUid).get();
  const session = sessionSnap.exists ? sessionSnap.data() : null;
  const expiresAt = session?.expiresAt;
  const expiresAtMs = expiresAt && typeof expiresAt.toMillis === "function"
    ? expiresAt.toMillis()
    : 0;
  if (!session || session.active !== true || session.role !== "teacher" ||
      session.schoolId !== schoolId || expiresAtMs <= now) {
    throw new OriginalMaterialTtsError(
      "permission-denied",
      "この学校で教材を作成する権限がありません。",
    );
  }
  const teacherId = String(session.teacherId || "").trim();
  const teacherSnap = await db.collection("schools").doc(schoolId)
    .collection("teachers").doc(teacherId).get();
  if (!teacherSnap.exists || teacherSnap.data()?.active === false) {
    throw new OriginalMaterialTtsError(
      "permission-denied",
      "この学校で教材を作成する権限がありません。",
    );
  }
  return { teacherId };
}

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildSsml(text, voiceName, speed) {
  const rate = `${Math.round((speed - 1) * 100)}%`;
  return `<speak version="1.0" xml:lang="en-US"><voice name="${voiceName}"><prosody rate="${rate}">${escapeXml(text)}</prosody></voice></speak>`;
}

function isPunctuationOnlyBoundary(value) {
  const token = String(value || "").trim();
  return token.length > 0 && !/[\p{L}\p{N}]/u.test(token);
}

function sentenceMatchesWithAbbreviations(text) {
  const marker = "\uE000";
  let protectedText = text
    // When a clock abbreviation continues into the same sentence, neither
    // period is a sentence boundary (for example, "a.m., we entered").
    .replace(/\b([ap])\.(m)\.(?=\s*[,;:]|\s+[a-z])/gi,
      `$1${marker}$2${marker}`)
    // Keep the final period available as a sentence boundary, but protect the
    // internal period in clock abbreviations such as a.m. and p.m.
    .replace(/\b([ap])\.(m)\./gi, `$1${marker}$2.`)
    // Titles do not end a sentence when followed by a name.
    .replace(/\b(Mr|Mrs|Ms|Dr|Prof|St)\./g, `$1${marker}`)
    // Protect internal periods in common Latin abbreviations.
    .replace(/\b([ei])\.([ge])\./gi, `$1${marker}$2${marker}`);

  return [...protectedText.matchAll(/[^.!?\n]+(?:[.!?]+[”’"']*|$)/g)]
    .map((match) => ({
      index: match.index || 0,
      raw: text.slice(match.index || 0, (match.index || 0) + match[0].length),
    }));
}

async function synthesize({ text, voiceName, speed, key, region }) {
  const config = sdk.SpeechConfig.fromSubscription(key, region);
  config.speechSynthesisVoiceName = voiceName;
  config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Riff16Khz16BitMonoPcm;
  const synthesizer = new sdk.SpeechSynthesizer(config, null);
  const words = [];
  synthesizer.wordBoundary = (_sender, event) => {
    const word = String(event.text || "").trim();
    if (!word || isPunctuationOnlyBoundary(word)) return;
    words.push({
      word,
      start: Number(event.audioOffset || 0) / 10000000,
      end: (Number(event.audioOffset || 0) + Number(event.duration || 0)) / 10000000,
      textOffset: Number(event.textOffset || 0),
      wordLength: Number(event.wordLength || word.length),
      probability: 1,
    });
  };
  return new Promise((resolve, reject) => {
    synthesizer.speakSsmlAsync(
      buildSsml(text, voiceName, speed),
      (result) => {
        synthesizer.close();
        if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
          reject(new Error(result.errorDetails || "TTS failed"));
          return;
        }
        resolve({ wav: Buffer.from(result.audioData), words });
      },
      (error) => {
        synthesizer.close();
        reject(error);
      },
    );
  });
}

function parseWav(buffer) {
  let offset = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataLength = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt " && offset + 8 + size <= buffer.length) {
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bitsPerSample = buffer.readUInt16LE(offset + 22);
    }
    if (id === "data") {
      dataStart = offset + 8;
      dataLength = Math.min(size, buffer.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16) throw new Error("Unsupported WAV output");
  return { dataStart, dataLength, sampleRate, channels, bytesPerFrame: channels * 2 };
}

function createWaveform(wav, samplesPerSecond = 100) {
  const info = parseWav(wav);
  const totalFrames = Math.floor(info.dataLength / info.bytesPerFrame);
  const framesPerPoint = Math.max(1, Math.round(info.sampleRate / samplesPerSecond));
  const raw = [];
  for (let start = 0; start < totalFrames; start += framesPerPoint) {
    const end = Math.min(totalFrames, start + framesPerPoint);
    let sumSq = 0;
    let count = 0;
    for (let frame = start; frame < end; frame++) {
      let peak = 0;
      for (let channel = 0; channel < info.channels; channel++) {
        const pos = info.dataStart + frame * info.bytesPerFrame + channel * 2;
        peak = Math.max(peak, Math.abs(wav.readInt16LE(pos)) / 32768);
      }
      sumSq += peak * peak;
      count++;
    }
    raw.push(Math.sqrt(sumSq / Math.max(1, count)));
  }
  const max = Math.max(0.00001, ...raw);
  return {
    version: 1,
    durationMs: Math.round((totalFrames / info.sampleRate) * 1000),
    samplesPerSecond,
    values: raw.map((value) => Math.max(0, Math.min(255, Math.round(value / max * 255)))),
  };
}

function createSubtitle(text, rawWords, durationMs) {
  let searchOffset = 0;
  const lowerText = text.toLowerCase();
  const spokenWords = rawWords.filter((word) => {
    const token = String(word?.word || "").trim();
    return token && !isPunctuationOnlyBoundary(token);
  });
  const words = spokenWords.map((word, index) => {
    const spoken = String(word.word || "").trim();
    const found = lowerText.indexOf(spoken.toLowerCase(), searchOffset);
    const textOffset = found >= 0 ? found : searchOffset;
    const wordLength = found >= 0 ? spoken.length : Number(word.wordLength || spoken.length);
    searchOffset = Math.min(text.length, textOffset + wordLength);
    return {
      word: spoken,
      start: word.start,
      end: word.end > word.start
        ? word.end
        : (spokenWords[index + 1]?.start ?? durationMs / 1000),
      probability: 1,
      textOffset,
      wordLength,
    };
  });
  // 文末記号の直後にある閉じ引用符も同じ字幕文へ含める。
  // 分離すると引用符だけのsegmentが長くハイライトされてしまう。
  const sentenceMatches = sentenceMatchesWithAbbreviations(text);
  const segments = sentenceMatches.map((match, index) => {
    const sentence = match.raw.trim();
    const startOffset = match.index;
    const endOffset = startOffset + match.raw.length;
    const sentenceWords = words.filter((word) =>
      word.textOffset >= startOffset && word.textOffset < endOffset);
    const fallbackStart = index === 0 ? 0 : Number(words[0]?.start || 0);
    const start = Number(sentenceWords[0]?.start ?? fallbackStart);
    const end = Number(sentenceWords.at(-1)?.end ?? Math.max(start, durationMs / 1000));
    return { id: index, start, end, text: sentence, words: sentenceWords };
  }).filter((segment) =>
    segment.text && !isPunctuationOnlyBoundary(segment.text));
  return { text, language: "en", segments };
}

async function generateOriginalMaterialTts({
  db,
  bucket,
  authUid,
  data,
  key,
  region,
  synthesizeFn = synthesize,
}) {
  const input = validateInput(data);
  const actor = await requireTeacherForSchool({ db, authUid, schoolId: input.schoolId });
  if (!key || !region) throw new Error("Speech service configuration missing");
  const hash = crypto.createHash("sha256")
    .update(`${input.text}\n${input.voice}\n${input.speed}`)
    .digest("hex").slice(0, 24);
  const base = `tts_${hash}`;
  const prefix = `school_materials/${input.schoolId}`;
  const paths = {
    source: `${prefix}/audio/${base}.wav`,
    audio: `${prefix}/audio/${base}_normalized.wav`,
    subtitles: `${prefix}/subtitles/${base}_subtitles.json`,
    translation: `${prefix}/subtitles/${base}_ja.json`,
    waveform: `${prefix}/waveforms/${base}_waveform.json`,
  };
  const required = [paths.source, paths.audio, paths.subtitles, paths.waveform];
  const existence = await Promise.all(required.map((path) => bucket.file(path).exists()));
  if (existence.every(([exists]) => exists)) {
    return { cached: true, hash, paths, voice: input.voice, speed: input.speed, text: input.text };
  }
  const result = await synthesizeFn({ ...input, key, region });
  const waveform = createWaveform(result.wav);
  const subtitle = createSubtitle(input.text, result.words, waveform.durationMs);
  const metadata = {
    metadata: {
      contentType: "audio/wav",
      cacheControl: "private,max-age=3600",
      metadata: { source: "teacher-tts", contentHash: hash, createdBy: actor.teacherId },
    },
    resumable: false,
  };
  await Promise.all([
    bucket.file(paths.source).save(result.wav, metadata),
    bucket.file(paths.audio).save(result.wav, metadata),
    bucket.file(paths.subtitles).save(JSON.stringify(subtitle, null, 2), {
      resumable: false,
      metadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-cache" },
    }),
    bucket.file(paths.waveform).save(JSON.stringify(waveform), {
      resumable: false,
      metadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-cache" },
    }),
  ]);
  return { cached: false, hash, paths, voice: input.voice, speed: input.speed, text: input.text };
}

module.exports = {
  MAX_TEXT_LENGTH,
  OriginalMaterialTtsError,
  createSubtitle,
  createWaveform,
  isPunctuationOnlyBoundary,
  generateOriginalMaterialTts,
  requireTeacherForSchool,
  validateInput,
};
