// Records every line the partner says in the stage dialogues, in the Israeli
// accent of the voice chat, so the page can play them on any device (GitHub
// Pages has no server to make audio). Run it after changing the dialogues:
//   node local/make-dialogue-audio.js
// It records only lines that have no clip yet, then rewrites
// dialogue-audio/index.json (line -> file) and removes unused clips.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { generateSample, geminiKey, TOPICS_FILE } = require("./serve.js");

const ROOT = path.resolve(__dirname, "..");
const PAGE = path.join(ROOT, "question-words-quiz.html");
const OUT = path.join(ROOT, "dialogue-audio");

// The partner of each stage's dialogue (local/dialogue-voices.json, also read by
// the server): men get a male voice with the same Israeli accent instructions
// as the voice chat's Israeli voice.
const MALE_VOICE = "Charon";
const PARTNER_IS_MALE = Object.fromEntries(Object.entries(require("./dialogue-voices.json")).map(([t, g]) => [t, g === "male"]));
// A line with the learner's name ("Nice to meet you, {name}!") is recorded
// without it; the local server records it with the name when it is said.
const withoutName = text => text.replace(/,? \{name\}/g, "").replace(/\{name\}/g, "");

const words = s => String(s).toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
function sameWords(said, text) {
  const filler = w => !["um", "uh", "hmm", "mm"].includes(w); // dropped on both sides: some lines have "Hmm"
  const a = words(said).filter(filler), b = words(text).filter(filler);
  // Letters only: the transcript sometimes runs words together ("kitchennow").
  return a.length > 0 && a.join("").replace(/'/g, "") === b.join("").replace(/'/g, "");
}

function dialogueLines() {
  const html = fs.readFileSync(PAGE, "utf8");
  const lines = [];
  let title = null;
  for (const row of html.split(/\r?\n/)) {
    const t = row.match(/^\s{4}title: ("(?:[^"\\]|\\.)*"),/);
    if (t) title = JSON.parse(t[1]);
    if (!row.includes('type: "dialogue"')) continue;
    for (const field of ["theyAsk", "reply", "yesReply", "noReply"]) {
      const m = row.match(new RegExp(`\\b${field}: ("(?:[^"\\\\]|\\\\.)*")`));
      if (m) lines.push({ title, text: withoutName(JSON.parse(m[1])) });
    }
  }
  return lines;
}

async function main() {
  const key = geminiKey();
  if (!key) throw new Error("Missing GEMINI_API_KEY in .env");
  const accent = JSON.parse(fs.readFileSync(TOPICS_FILE, "utf8")).accents.find(a => a.id === "israeli");
  fs.mkdirSync(OUT, { recursive: true });
  const index = {};
  const lines = dialogueLines();
  let made = 0, failed = 0;
  for (const { title, text } of lines) {
    if (!(title in PARTNER_IS_MALE)) throw new Error("No partner voice for stage " + title);
    const voice = PARTNER_IS_MALE[title] ? MALE_VOICE : accent.voice;
    const id = crypto.createHash("sha1").update(voice + "|" + accent.instruction + "|" + text).digest("hex").slice(0, 12);
    const file = `${id}.wav`;
    if (!fs.existsSync(path.join(OUT, file))) {
      // The voice sometimes adds or drops words: keep only a take that says the line.
      let wav = null;
      for (let attempt = 1; attempt <= 6 && !wav; attempt++) {
        try {
          const take = await generateSample(accent, key, text, voice);
          if (sameWords(take.said, text)) wav = take;
          else console.log(`  try ${attempt} said: ${take.said}`);
        } catch (e) { console.log(`  try ${attempt} failed: ${e.message}`); await new Promise(r => setTimeout(r, 3000 * attempt)); }
      }
      if (!wav) { failed++; console.log(`FAILED  ${text}`); continue; }
      fs.writeFileSync(path.join(OUT, file), wav);
      made++;
      console.log(`${voice.padEnd(7)} ${(wav.length / 48000).toFixed(1)}s  ${text}`);
    }
    index[text] = file;
  }
  const used = new Set(Object.values(index));
  for (const f of fs.readdirSync(OUT)) if (f.endsWith(".wav") && !used.has(f)) fs.unlinkSync(path.join(OUT, f));
  fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 1) + "\n");
  console.log(`\n${lines.length} lines, ${made} recorded now, ${failed} failed.`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
