// Friends' personal links for the phone mic. The list is local/friend-links.txt
// (not in git). This creates it if it is missing, then uploads the active codes
// to the Worker. To cancel one: change its "פעיל" to "מבוטל" and run
//   node local/friends.js
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { spawnSync } = require("child_process");
const FILE = path.join(__dirname, "friend-links.txt");
const PAGE = "https://ziv-nuriel.github.io/english-app/question-words-quiz.html#mic=";
const COUNT = 12;

if (!fs.existsSync(FILE)) {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const newCode = () => Array.from({ length: 14 }, () => abc[crypto.randomInt(abc.length)]).join("");
  const rows = Array.from({ length: COUNT }, (_, i) => `חבר ${i + 1}\r\nשם: \r\nמצב: פעיל\r\n${PAGE}${newCode()}\r\n`);
  fs.writeFileSync(FILE, "\ufeffקישורים אישיים לחברים - קישור אחד לכל חבר\r\nלביטול: לשנות \"פעיל\" ל\"מבוטל\", לשמור, ולהריץ node local/friends.js\r\n\r\n" + rows.join("\r\n"), { flag: "wx" });
}

const codes = {};
let id = null, active = false, cancelled = 0;
for (const line of fs.readFileSync(FILE, "utf8").split(/\r?\n/)) {
  const friend = /^חבר (\d+)/.exec(line), state = /^מצב:\s*(\S+)/.exec(line), link = /#mic=([a-z0-9]+)/.exec(line);
  if (friend) { id = "friend" + friend[1]; active = false; }
  else if (state) active = state[1] === "פעיל";
  else if (link && id) { if (active) codes[id] = link[1]; else cancelled++; }
}
const res = spawnSync("npx --yes wrangler@latest secret put FRIEND_CODES", {
  cwd: path.join(__dirname, "..", "speech-worker"), shell: true, input: JSON.stringify(codes), encoding: "utf8",
  env: { ...process.env, WRANGLER_HIDE_BANNER: "true" }
});
if (res.status !== 0) { console.error("Upload failed:\n" + res.stderr); process.exit(1); }
console.log(`Active: ${Object.keys(codes).length}, cancelled: ${cancelled}`);
