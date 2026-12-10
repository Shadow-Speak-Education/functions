// tools/tts_voice_compare.js
// 使い方:
//   SPEECH_KEY=... SPEECH_REGION=japaneast node tools/tts_voice_compare.js
//
// 出力:
//   tools/voice_samples/*.mp3
//   tools/voice_samples/index.html

import fs from "fs";
import path from "path";

const SPEECH_KEY = process.env.SPEECH_KEY;
const SPEECH_REGION = process.env.SPEECH_REGION;

if (!SPEECH_KEY || !SPEECH_REGION) {
  console.error("❌ SPEECH_KEY と SPEECH_REGION を環境変数で設定してね");
  process.exit(1);
}

// ✅ ここが聞き比べ文章（共通）
const TEXT = `May I have your attention, please.
This is an important announcement for all students.
The library will close at 6:30 p.m. today due to staff training.
Please return all borrowed books by Friday, March 15.
If you have any questions, ask your teacher after class.
Thank you for your cooperation.`;

// ✅ 今の設定そのまま使う
const VOICES = {
  A: "en-US-GuyNeural",
  B: "en-US-JennyNeural",
  C: "en-US-AriaNeural",
  D: "en-US-DavisNeural",
  E: "en-US-AmberNeural",
  F: "en-US-BrandonNeural",
  evaluation: "en-US-JennyNeural",
};

const OUT_DIR = path.resolve("tools/voice_samples");
fs.mkdirSync(OUT_DIR, { recursive: true });

function escapeXml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function ttsToMp3({ voiceName, text, outPath }) {
  const url = `https://${SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`;

  // mp3の標準品質（必要なら別のフォーマットに変更OK）
  const outputFormat = "audio-24khz-48kbitrate-mono-mp3";

  const ssml = `
<speak version="1.0" xml:lang="en-US">
  <voice name="${voiceName}">
    ${escapeXml(text)}
  </voice>
</speak>`.trim();

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": SPEECH_KEY,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": outputFormat,
      "User-Agent": "voice-compare-script",
    },
    body: ssml,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`TTS failed (${res.status}): ${errText}`);
  }

  const arrayBuf = await res.arrayBuffer();
  fs.writeFileSync(outPath, Buffer.from(arrayBuf));
}

function buildHtml(files) {
  const rows = files
    .map(
      ({ key, voice, file }) => `
<div style="padding:12px;border:1px solid #ddd;border-radius:12px;margin:10px 0;">
  <div style="font-weight:700;margin-bottom:6px;">${key} — ${voice}</div>
  <audio controls preload="none" src="./${file}"></audio>
</div>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Voice Compare</title>
</head>
<body style="font-family:system-ui, -apple-system, Segoe UI, Roboto; max-width:720px; margin:24px auto; padding:0 12px;">
  <h1 style="margin:0 0 8px;">Voice Compare</h1>
  <p style="margin:0 0 16px; color:#444;">Same text, different voices. Listen and decide.</p>
  ${rows}
  <hr />
  <pre style="white-space:pre-wrap;background:#f7f7f7;padding:12px;border-radius:12px;">${TEXT}</pre>
</body>
</html>`;
}

async function main() {
  const files = [];

  for (const [key, voice] of Object.entries(VOICES)) {
    const safeVoice = voice.replace(/[^a-zA-Z0-9_-]/g, "_");
    const file = `${key}_${safeVoice}.mp3`;
    const outPath = path.join(OUT_DIR, file);

    console.log(`🎙 生成中: ${key} -> ${voice}`);
    await ttsToMp3({ voiceName: voice, text: TEXT, outPath });
    console.log(`✅ 完了: ${outPath}`);

    files.push({ key, voice, file });
  }

  const html = buildHtml(files);
  fs.writeFileSync(path.join(OUT_DIR, "index.html"), html, "utf-8");

  console.log("\n🟢 できた！");
  console.log(`- mp3: ${OUT_DIR}`);
  console.log(`- 再生ページ: ${path.join(OUT_DIR, "index.html")}`);
  console.log("（Finderで index.html を開けば一気に聞き比べできる）");
}

main().catch((e) => {
  console.error("❌ エラー:", e);
  process.exit(1);
});

