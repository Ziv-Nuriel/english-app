// Real-time voice conversation (Gemini Live API, native audio) that works like
// a phone call: the learner dials, it rings, the partner picks up after a few
// seconds and speaks first. Usage:
//   VoiceChat.mount(containerEl, { stage, material })
//   VoiceChat.stop()   // ends any running conversation (e.g. on navigation)
// The page asks the local server (/api/live-token) for a single-use ephemeral
// token; the Gemini API key never reaches the browser.
(function () {
  const IN_RATE = 16000;   // Live API input: 16-bit PCM, 16 kHz
  const OUT_RATE = 24000;  // Live API output: 16-bit PCM, 24 kHz
  const CHUNK_SAMPLES = 1600; // 100 ms of mic audio per message
  // The model barely slows down when asked to, so the partner's voice is
  // time-stretched in the browser (same pitch, 12% slower).
  const PLAYBACK_SPEED = 0.88;

  // Noise gate: steady room noise (fans, hum) would keep the server's voice
  // detection "hearing speech" forever, so it would never reply. Below the
  // gate we send digital silence instead. The threshold follows the room's
  // noise floor, and the gate stays open briefly so word endings aren't cut.
  const GATE_MIN = 0.012, GATE_MAX = 0.08, GATE_RATIO = 2.5, GATE_HOLD_MS = 600;

  // AudioWorklet: converts mic audio (already at 16 kHz) to Int16 chunks.
  const CAPTURE_WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(${CHUNK_SAMPLES}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
        this.buf = new Int16Array(${CHUNK_SAMPLES});
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);`;

  const CSS = `
  .vc-label { font-size: .8rem; font-weight: 600; color: var(--ink-soft); margin: 0 0 .4rem; }
  .vc-mic {
    font: inherit; font-size: .85rem; max-width: 100%; margin-bottom: 1rem;
    padding: .4rem .6rem; border-radius: 6px;
    background: var(--card); color: var(--ink); border: 1px solid var(--rule);
  }
  .vc-log {
    border: 1px solid var(--rule); border-radius: 6px; padding: 1rem;
    min-height: 10rem; display: flex; flex-direction: column; gap: .6rem;
  }
  .vc-log:empty::before {
    content: "התמלול של השיחה יופיע כאן";
    color: var(--ink-soft); font-size: .9rem; direction: rtl; text-align: right;
  }
  .vc-msg {
    max-width: 85%; padding: .55rem .8rem; border-radius: 6px; line-height: 1.45;
    overflow-wrap: anywhere; text-align: left;
    scroll-margin-bottom: 8rem; /* keep new lines visible above the bottom bar */
  }
  .vc-msg.ai { background: var(--accent-soft); align-self: flex-start; }
  .vc-msg.user { border: 1px solid var(--rule); align-self: flex-end; }
  .vc-who {
    display: block; font-size: .72rem; text-transform: uppercase; letter-spacing: .05em;
    color: var(--ink-soft); margin-bottom: .15rem;
  }
  .vc-msg.interrupted .vc-text::after { content: " …"; color: var(--ink-soft); }
  .vc-people { display: grid; grid-template-columns: repeat(6, 1fr); gap: .4rem; margin-bottom: 1rem; }
  @media (max-width: 560px) { .vc-people { grid-template-columns: repeat(3, 1fr); } }
  .vc-person {
    font: inherit; color: var(--ink); background: var(--card); cursor: pointer; padding: .6rem .3rem;
    border: 2px solid var(--rule); border-radius: 14px; display: grid; justify-items: center; gap: .15rem;
  }
  .vc-person:hover { border-color: var(--accent); }
  .vc-person.active { border-color: var(--accent); background: var(--accent-soft); }
  .vc-person:focus-visible { outline: 3px solid var(--highlight); outline-offset: 2px; }
  .vc-person .vc-avatar { width: 3rem; height: 3rem; }
  .vc-person b { font-size: .92rem; }
  .vc-person small { font-size: .78rem; color: var(--ink-soft); }
  .vc-card { border: 1px solid var(--rule); border-radius: 18px; padding: 1.1rem; margin-bottom: .8rem; min-height: 19rem; }
  .vc-top { display: flex; align-items: center; gap: 1rem; }
  .vc-top .vc-info { flex: 1; min-width: 0; }
  .vc-top .vc-avatar { width: 5.2rem; height: 5.2rem; }
  .vc-flag { width: 1.5rem; height: 1rem; border-radius: 3px; vertical-align: -.1rem; margin-inline-start: .4rem; box-shadow: 0 0 0 1px #0002; }
  .vc-card h4 { font-size: .8rem; font-weight: 600; color: var(--ink-soft); margin: 1rem 0 .4rem; }
  .vc-hobbies { display: flex; flex-wrap: wrap; gap: .4rem; list-style: none; margin: 0; padding: 0; }
  .vc-hobbies li { background: var(--accent-soft); border-radius: 99px; padding: .3rem .75rem; font-size: .88rem; }
  .vc-card p { margin: 0; font-size: .92rem; line-height: 1.5; }
  .vc-name { font-weight: 700; font-size: 1.15rem; }
  .vc-about { color: var(--ink-soft); font-size: .88rem; }
  .vc-avatar svg { width: 100%; height: 100%; display: block; }
  .vc-avatar {
    width: 3.4rem; height: 3.4rem; border-radius: 50%; flex: none;
    overflow: hidden;
  }
  .vc-round {
    width: 3.6rem; height: 3.6rem; border-radius: 50%; border: none; flex: none;
    display: grid; place-items: center; cursor: pointer; padding: 0;
    background: #ffffff2e; color: #fff;
  }
  .vc-round svg { width: 1.6rem; height: 1.6rem; fill: currentColor; }
  .vc-round:focus-visible { outline: 3px solid var(--highlight); outline-offset: 3px; }
  .vc-round:disabled { opacity: .5; cursor: default; }
  .vc-round.dial { background: #1f9d55; }
  .vc-round.hang { background: #e0353b; }
  .vc-round.hang svg { transform: rotate(135deg); }
  .vc-round.on { background: #fff; color: #1d1a33; }
  .vc-status { font-size: .9rem; color: var(--ink-soft); margin: 0 0 1rem; min-height: 1.4em; }
  .vc-status.error { color: var(--wrong); }
  .vc-call {
    position: fixed; inset: 0; z-index: 1002; direction: rtl; color: #fff;
    background: linear-gradient(#3b3468, #17142b 70%);
    display: flex; flex-direction: column; align-items: center;
    padding: max(2rem, env(safe-area-inset-top)) 1.2rem max(2rem, env(safe-area-inset-bottom));
  }
  .vc-call .vc-name { font-size: 2rem; margin-top: 1rem; }
  .vc-line { font-size: 1.1rem; color: #d5d0ee; min-height: 1.5em; font-variant-numeric: tabular-nums; }
  .vc-line.low { color: #ffb3b5; }
  .vc-call .vc-status { color: #d5d0ee; text-align: center; margin: .3rem 0 0; }
  .vc-call .vc-status.error { color: #ffb3b5; }
  .vc-call .vc-avatar { width: 7.5rem; height: 7.5rem; margin-top: 4vh; }
  .vc-call.ringing .vc-avatar { animation: vc-ring 2s ease-out infinite; }
  .vc-call.speaking .vc-avatar { animation: vc-ring 1.1s ease-out infinite; }
  @keyframes vc-ring { from { box-shadow: 0 0 0 0 #ffffff66; } to { box-shadow: 0 0 0 1.6rem #ffffff00; } }
  .vc-captions { flex: 1; min-height: 0; width: min(34rem, 100%); margin: 1.2rem 0; overflow-y: auto; }
  .vc-captions .vc-log { display: none; border: none; padding: 0; min-height: 0; }
  .vc-captions.show .vc-log { display: flex; }
  .vc-captions .vc-log:empty::before { color: #d5d0ee; text-align: center; }
  .vc-captions .vc-msg.ai { background: #ffffff24; }
  .vc-captions .vc-msg.user { border-color: #ffffff55; }
  .vc-captions .vc-who { color: #d5d0ee; }
  .vc-meter { width: 8rem; height: .3rem; background: #ffffff2e; border-radius: 3px; overflow: hidden; margin-bottom: 1.4rem; }
  .vc-meter span { display: block; height: 100%; width: 0; background: #ffffff77; transition: width .08s linear; }
  .vc-meter.open span { background: #4cd38c; }
  .vc-keys { display: flex; gap: 2rem; }
  .vc-key { display: flex; flex-direction: column; align-items: center; gap: .4rem; font-size: .82rem; width: 4.4rem; }
  .vc-keys .vc-round { width: 4.2rem; height: 4.2rem; }
  @media (prefers-reduced-motion: reduce) { .vc-call .vc-avatar { animation: none !important; } }
  .vc-rec { margin-top: 1rem; display: flex; align-items: center; gap: .75rem; flex-wrap: wrap; }
  .vc-rec:empty { display: none; }
  .vc-rec audio { flex: 1; min-width: 14rem; }
  .vc-rec a { font-size: .85rem; color: var(--accent); }`;

  const PREFS_KEY = "voiceChatPrefs";
  const ICON_PHONE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15.2 15.2 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z"/></svg>`;
  const ICON_MUTE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-5.9-.8L15 10.1V11zM4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.2 2.7l1.7 1.7A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 3-1.1l3.7 3.7 1.3-1.3zM19 11h-2a5 5 0 0 1-.4 1.9l1.5 1.5A7 7 0 0 0 19 11z"/></svg>`;
  const ICON_CAPTIONS = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zM5 11h7v2H5zm10 6H5v-2h10zm4 0h-2v-2h2zm0-4h-5v-2h5z"/></svg>`;
  const RING_MIN_MS = 4000, RING_MAX_MS = 9000; // how long it rings before they pick up
  const NO_ANSWER_MS = 35000;
  let prefs = { accent: "american", captions: false };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS_KEY)) || {}); } catch (e) {}
  let topicsReady = null;
  let ui = null; // elements of the mounted section
  let preview = null; // accent sample currently playing
  let s = null;  // current session state, null when idle

  // Only one conversation at a time: starting in another tab stops this one.
  const tabs = "BroadcastChannel" in window ? new BroadcastChannel("voice-chat") : null;
  if (tabs) tabs.onmessage = ev => {
    if (ev.data === "started" && s) end("השיחה נעצרה כי התחילה שיחה בלשונית אחרת");
  };
  window.addEventListener("pagehide", () => end("", "", true));

  function loadTopics() {
    if (!topicsReady) topicsReady = fetch("voice-topics.json").then(r => r.json());
    return topicsReady;
  }

  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {}
  }

  const READY = "לחצו על הכפתור הירוק כדי לחייג";

  // Drawn portraits and flags (Windows has no flag emoji).
  function portrait({ look: l }) {
    const back = {
      long: `<path d="M24 46C22 14 78 14 76 46L82 88H18Z" fill="${l.hair}"/>`,
      bob: `<path d="M23 46C21 14 79 14 77 46L78 68Q50 76 22 68Z" fill="${l.hair}"/>`,
    }[l.style] || "";
    const top = {
      long: `<path d="M29 45C27 18 73 18 71 45Q62 30 47 29Q38 39 29 45Z" fill="${l.hair}"/>`,
      bob: `<path d="M29 45C27 18 73 18 71 45Q66 33 50 33T29 45Z" fill="${l.hair}"/>`,
      short: `<path d="M28 44C25 15 75 15 72 44Q69 32 60 31Q45 34 34 30Q30 36 28 44Z" fill="${l.hair}"/>`,
      wavy: `<path d="M27 50C20 12 80 10 73 50Q72 35 63 31Q56 38 47 31Q41 38 34 33Q29 40 27 50Z" fill="${l.hair}"/>`,
      curly: `<g fill="${l.hair}"><circle cx="31" cy="34" r="8"/><circle cx="39" cy="25" r="9"/><circle cx="51" cy="22" r="9"/><circle cx="62" cy="26" r="9"/><circle cx="69" cy="35" r="8"/><path d="M31 36Q50 24 69 36L66 28H34Z"/></g>`,
    }[l.style];
    return `<svg viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" fill="${l.bg}"/>${back}
      <path d="M14 100Q16 78 40 75H60Q84 78 86 100Z" fill="${l.shirt}"/><path d="M42 62H58V76Q50 84 42 76Z" fill="${l.skin}"/>
      <ellipse cx="50" cy="48" rx="21" ry="24" fill="${l.skin}"/>
      ${l.beard ? `<path d="M29 50Q30 74 50 75Q70 74 71 50Q66 59 58 58Q50 55 42 58Q34 59 29 50Z" fill="${l.hair}"/>` : ""}
      ${top}
      <g fill="#2a2030"><circle cx="42" cy="47" r="2.4"/><circle cx="58" cy="47" r="2.4"/></g>
      <g fill="none" stroke="${l.hair}" stroke-width="2" stroke-linecap="round"><path d="M38 41Q42 38.500 46 41M54 41Q58 38.500 62 41"/></g>
      ${l.freckles ? `<g fill="#c98a5e"><circle cx="37" cy="54" r=".9"/><circle cx="40" cy="56" r=".9"/><circle cx="60" cy="56" r=".9"/><circle cx="63" cy="54" r=".9"/></g>` : ""}
      ${l.glasses ? `<g fill="none" stroke="#2a2030" stroke-width="1.6"><circle cx="42" cy="47" r="6.500"/><circle cx="58" cy="47" r="6.500"/><path d="M48.500 47H51.500"/></g>` : ""}
      ${l.mustache ? `<path d="M40 59Q45 54 50 57Q55 54 60 59Q54 61 50 59Q46 61 40 59Z" fill="${l.hair}"/>` : ""}
      <path d="M43 61.500Q50 68 57 61.500Q50 63.500 43 61.500Z" fill="#fff" stroke="#9c4a3c" stroke-width="1.200"/></svg>`;
  }
  const UNION = `<path fill="#012169" d="M0 0h30v20H0z"/><path stroke="#fff" stroke-width="4" d="M0 0l30 20M30 0L0 20"/><path stroke="#c8102e" stroke-width="1.500" d="M0 0l30 20M30 0L0 20"/><path stroke="#fff" stroke-width="6" d="M15 0v20M0 10h30"/><path stroke="#c8102e" stroke-width="3.500" d="M15 0v20M0 10h30"/>`;
  const FLAGS = {
    american: `<path fill="#fff" d="M0 0h30v20H0z"/><path stroke="#b22234" stroke-width="1.540" d="M0 .77h30M0 3.850h30M0 6.920h30M0 10h30M0 13.080h30M0 16.150h30M0 19.230h30"/><path fill="#3c3b6e" d="M0 0h13v10.770H0z"/><path stroke="#fff" stroke-width="1" stroke-dasharray="1 1.500" d="M1.500 2.500h10M1.500 5.400h10M1.500 8.300h10"/>`,
    british: UNION,
    australian: `<path fill="#012169" d="M0 0h30v20H0z"/><svg width="15" height="10" viewBox="0 0 30 20">${UNION}</svg><g fill="#fff"><circle cx="7.500" cy="15" r="1.800"/><circle cx="22.500" cy="3.500" r="1.100"/><circle cx="22.500" cy="16.500" r="1.100"/><circle cx="18.500" cy="9" r="1.100"/><circle cx="26.500" cy="8" r="1.100"/></g>`,
    irish: `<path fill="#fff" d="M0 0h30v20H0z"/><path fill="#169b62" d="M0 0h10v20H0z"/><path fill="#ff883e" d="M20 0h10v20H20z"/>`,
    indian: `<path fill="#fff" d="M0 0h30v20H0z"/><path fill="#ff9933" d="M0 0h30v6.670H0z"/><path fill="#138808" d="M0 13.330h30V20H0z"/><circle cx="15" cy="10" r="2.500" fill="none" stroke="#000080" stroke-width=".7"/>`,
    israeli: `<path fill="#fff" d="M0 0h30v20H0z"/><path fill="#0038b8" d="M0 2h30v3H0zM0 15h30v3H0z"/><path fill="none" stroke="#0038b8" stroke-width=".8" d="M15 6.500l3 5.200h-6zM15 13.500l-3-5.200h6z"/>`,
  };
  const flag = id => FLAGS[id] ? `<svg class="vc-flag" viewBox="0 0 30 20" aria-hidden="true">${FLAGS[id]}</svg>` : "";

  // ---- UI ----------------------------------------------------------------
  function mount(container, opts) {
    end("", "", true);
    stopSample();
    clearRecording();
    if (!document.getElementById("vc-style")) {
      const style = document.createElement("style");
      style.id = "vc-style";
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    container.dir = "rtl";
    container.innerHTML = `
      <p class="vc-label">עם מי מדברים?</p>
      <div class="vc-people" data-vc="accents"></div>
      <div class="vc-card" data-vc="card"></div>
      <p class="vc-status" data-vc="status" role="status">טוען…</p>
      <p class="vc-label">מיקרופון</p>
      <select class="vc-mic" data-vc="mic"><option value="">ברירת המחדל של המחשב</option></select>
      <div data-vc="logHome"><div class="vc-log" data-vc="log" dir="ltr"></div></div>
      <div class="vc-rec" data-vc="rec"></div>`;
    const q = name => container.querySelector(`[data-vc="${name}"]`);
    ui = {
      container, opts,
      accents: q("accents"), card: q("card"), mic: q("mic"), log: q("log"), logHome: q("logHome"), rec: q("rec"),
      status: q("status"),
    };
    const mine = ui;
    ui.card.onclick = e => { if (!s && e.target.closest(".dial")) start(); };
    ui.accents.onclick = e => {
      const btn = e.target.closest("[data-accent]");
      if (!btn || s) return;
      prefs.accent = btn.dataset.accent;
      savePrefs();
      renderAccents();
      ui.accents.querySelector(".active").focus({ preventScroll: true }); // the buttons were redrawn
      playSample(btn.dataset.accent);
    };
    ui.mic.onchange = () => {
      prefs.micId = ui.mic.value;
      savePrefs();
    };
    renderMics();
    loadTopics().then(topics => {
      if (ui !== mine) return;
      ui.topics = topics;
      if (!topics.accents.some(a => a.id === prefs.accent)) prefs.accent = topics.accents[0].id;
      renderAccents();
      setStatus(READY);
    }).catch(() => setStatus("לא הצלחתי לטעון את הגדרות השיחה", "error"));
  }

  // Plays a short clip in the chosen accent (generated once by the server).
  async function playSample(id) {
    stopSample();
    const mine = preview = { audio: null };
    const name = ui.topics.accents.find(a => a.id === id).contact.name;
    setStatus(`טוען את הקול של ${name}…`);
    try {
      const res = await fetch("api/accent-sample?accent=" + encodeURIComponent(id));
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `שגיאה ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      if (preview !== mine || s) { URL.revokeObjectURL(url); return; }
      mine.audio = new Audio(url);
      mine.audio.playbackRate = PLAYBACK_SPEED; // same pace as the conversation (pitch is kept)
      mine.audio.onended = () => {
        URL.revokeObjectURL(url);
        if (preview === mine) { preview = null; setStatus(READY); }
      };
      setStatus(`הקול של ${name}`, "speaking");
      await mine.audio.play();
    } catch (err) {
      if (preview === mine) {
        preview = null;
        setStatus(err.message === "Failed to fetch" ? "דוגמאות עובדות רק דרך השרת המקומי" : "לא הצלחתי להשמיע דוגמה: " + err.message, "error");
      }
    }
  }

  function stopSample() {
    if (preview && preview.audio) preview.audio.pause();
    preview = null;
  }

  // The people to call, and the profile of the chosen one (like a taxi driver's card).
  function renderAccents() {
    if (!ui || !ui.topics) return;
    const chosen = ui.topics.accents.find(a => a.id === prefs.accent), c = ui.contact = chosen.contact;
    const off = s ? " disabled" : "";
    ui.accents.innerHTML = ui.topics.accents.map(a =>
      `<button class="vc-person${a === chosen ? " active" : ""}" data-accent="${a.id}" aria-pressed="${a === chosen}"${off}>
        <span class="vc-avatar">${portrait(a.contact)}</span><b>${a.contact.name}</b><small>${a.label}</small></button>`
    ).join("");
    const stage = ui.topics.stages[ui.opts.stage] || ui.topics.stages[0];
    ui.card.innerHTML = `
      <div class="vc-top">
        <div class="vc-avatar">${portrait(c)}</div>
        <div class="vc-info">
          <div class="vc-name"><bdi>${c.name}</bdi>${flag(chosen.id)}</div>
          <div class="vc-about">${c.job} · ${c.age}</div>
          <div class="vc-about">${c.city} · מבטא ${chosen.label}</div>
        </div>
        <button class="vc-round dial" aria-label="חיוג אל ${c.name}" title="חיוג"${off}>${ICON_PHONE}</button>
      </div>
      <h4>תחביבים</h4>
      <ul class="vc-hobbies">${c.hobbies.map(h => `<li>${h.icon} ${h.he}</li>`).join("")}</ul>
      <h4>כדאי לדעת</h4>
      <p>${c.fact}</p>
      <h4>על מה מדברים היום</h4>
      <p dir="ltr">${stage.brief.replace("{name}", c.name)}</p>`;
  }

  // Device names are only listed once the site has mic permission, so this
  // runs again after each start.
  async function renderMics() {
    if (!ui || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const mine = ui;
    const mics = (await navigator.mediaDevices.enumerateDevices().catch(() => []))
      .filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
    if (ui !== mine) return;
    const esc = t => t.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    ui.mic.innerHTML = `<option value="">ברירת המחדל של המחשב</option>` + mics.map((d, i) =>
      `<option value="${esc(d.deviceId)}">${esc(d.label || "מיקרופון " + (i + 1))}</option>`).join("");
    ui.mic.value = mics.some(d => d.deviceId === prefs.micId) ? prefs.micId : "";
    ui.mic.disabled = !!s;
  }

  // During a call the status goes to the call screen, otherwise to the card.
  function setStatus(text, mode = "") {
    if (!ui) return;
    if (s && s.micWarned && mode !== "error") text = null; // keep the mic warning visible
    const el = s ? s.view.status : ui.status;
    if (text !== null) {
      el.textContent = text;
      el.className = "vc-status" + (mode === "error" ? " error" : "");
    }
    if (s) s.view.root.classList.toggle("speaking", mode === "speaking");
  }

  // ---- Call screen -------------------------------------------------------
  function openCallScreen() {
    const root = document.createElement("div");
    root.className = "vc-call";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "שיחת טלפון עם " + ui.contact.name);
    root.innerHTML = `
      <div class="vc-avatar" aria-hidden="true">${portrait(ui.contact)}</div>
      <div class="vc-name">${ui.contact.name}</div>
      <div class="vc-line" data-vc="line" dir="auto"></div>
      <p class="vc-status" data-vc="status" role="status"></p>
      <div class="vc-captions" data-vc="captions"></div>
      <div class="vc-meter" data-vc="meter" title="עוצמת המיקרופון"><span data-vc="meterBar"></span></div>
      <div class="vc-keys">
        <div class="vc-key"><button class="vc-round" data-vc="mute" aria-label="השתקה" aria-pressed="false">${ICON_MUTE}</button>השתקה</div>
        <div class="vc-key"><button class="vc-round hang" data-vc="hang" aria-label="ניתוק">${ICON_PHONE}</button>ניתוק</div>
        <div class="vc-key"><button class="vc-round" data-vc="cc" aria-label="כתוביות" aria-pressed="false">${ICON_CAPTIONS}</button>כתוביות</div>
      </div>`;
    const q = name => root.querySelector(`[data-vc="${name}"]`);
    const view = { root, line: q("line"), status: q("status"), captions: q("captions"), meter: q("meter"), meterBar: q("meterBar"), hang: q("hang") };
    const press = (btn, on) => { btn.classList.toggle("on", on); btn.setAttribute("aria-pressed", String(on)); };
    const showCaptions = () => { view.captions.classList.toggle("show", prefs.captions); press(q("cc"), prefs.captions); };
    view.hang.onclick = () => end();
    q("mute").onclick = () => {
      if (!s || s.view !== view) return;
      s.muted = !s.muted;
      press(q("mute"), s.muted);
      applyMute();
    };
    q("cc").onclick = () => { prefs.captions = !prefs.captions; savePrefs(); showCaptions(); };
    showCaptions();
    view.captions.appendChild(ui.log);
    document.body.appendChild(root);
    view.hang.focus();
    return view;
  }

  // A disabled track gives silence to both the partner and the recording.
  function applyMute() {
    if (s && s.stream) s.stream.getAudioTracks().forEach(t => { t.enabled = !s.muted; });
  }

  // ---- Phone sounds ------------------------------------------------------
  function tone(ctx, out, freqs, at, seconds, volume) {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(volume / freqs.length, at + 0.01);
    gain.gain.setValueAtTime(volume / freqs.length, at + seconds - 0.01);
    gain.gain.linearRampToValueAtTime(0, at + seconds);
    gain.connect(out);
    for (const f of freqs) {
      const osc = ctx.createOscillator();
      osc.frequency.value = f;
      osc.connect(gain);
      osc.start(at);
      osc.stop(at + seconds);
    }
  }

  // Key tones while the number appears, then the Israeli ringback tone
  // (400 Hz, 1 s on, 3 s off) until they pick up.
  function dial(session) {
    const ctx = session.playCtx, line = session.view.line;
    const later = (ms, fn) => session.timers.push(setTimeout(() => { if (s === session) fn(); }, ms));
    const out = session.lineOut = ctx.createGain();
    out.connect(ctx.destination);
    let ms = 300;
    [...ui.contact.number].forEach((ch, i) => {
      if (ch !== "-") {
        const n = ch === "0" ? 10 : Number(ch) - 1;
        const freqs = [[697, 770, 852, 941][Math.floor(n / 3)], [1209, 1336, 1477][n % 3]];
        later(ms, () => tone(ctx, out, n === 10 ? [941, 1336] : freqs, ctx.currentTime + 0.01, 0.12, 0.16));
        ms += 190;
      }
      later(ms - 190, () => { line.textContent = ui.contact.number.slice(0, i + 1); });
    });
    ms += 600;
    later(ms, () => {
      session.view.root.classList.add("ringing");
      line.textContent = "מחייג…";
      const ring = () => { if (!session.startedAt && s === session) tone(ctx, out, [400], ctx.currentTime + 0.01, 1, 0.14); };
      ring();
      session.ringId = setInterval(ring, 4000);
      session.answerAt = Date.now() + RING_MIN_MS + Math.random() * (RING_MAX_MS - RING_MIN_MS);
      tryAnswer();
    });
  }

  // They pick up once it rang long enough AND their "Hello?" has arrived, so
  // the line is never silent after the pickup.
  function tryAnswer() {
    if (!s || s.startedAt || !s.answerAt || !s.greetingReady) return;
    const wait = s.answerAt - Date.now(), session = s;
    if (wait > 0) {
      clearTimeout(s.answerId);
      s.answerId = setTimeout(() => { if (s === session) tryAnswer(); }, wait);
      return;
    }
    clearInterval(s.ringId);
    clearTimeout(s.noAnswerId);
    s.lineOut.disconnect(); // cuts the ring in the middle, like a real pickup
    s.view.root.classList.remove("ringing");
    tone(s.playCtx, s.playCtx.destination, [180, 950], s.playCtx.currentTime + 0.01, 0.04, 0.12); // click
    s.startedAt = Date.now();
    s.timerId = setInterval(tick, 250);
    tick();
    setStatus("");
    try { startRecording(s); } catch (e) { console.warn("Recording unavailable", e); }
    s.nextPlayTime = s.playCtx.currentTime + 0.7; // the phone moves to the ear
    const held = s.held;
    s.held = [];
    held.forEach(onServerContent);
  }

  function fmt(sec) {
    sec = Math.max(0, Math.ceil(sec));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function gate(chunk) {
    let sum = 0;
    for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
    const rms = Math.sqrt(sum / chunk.length) / 0x8000;
    // Floor drops fast toward quiet levels and creeps up slowly (~1%/chunk).
    s.noiseFloor = rms < s.noiseFloor ? s.noiseFloor * 0.8 + rms * 0.2 : s.noiseFloor * 1.01;
    const threshold = Math.min(GATE_MAX, Math.max(GATE_MIN, s.noiseFloor * GATE_RATIO));
    const now = performance.now();
    if (rms > threshold) s.gateUntil = now + GATE_HOLD_MS;
    const open = now < s.gateUntil;
    // A mic that stays at digital silence is the wrong device (e.g. a virtual
    // VoiceMeeter input), not a quiet room: tell the learner to pick another.
    s.micPeak = Math.max(s.micPeak, rms);
    if (s.muted) s.micSince = now;
    else if (!s.micWarned && now - s.micSince > 4000 && s.micPeak < 0.001) {
      s.micWarned = true;
      const label = s.stream.getAudioTracks()[0].label;
      setStatus(`לא מגיע קול מהמיקרופון${label ? ` "${label}"` : ""}: נתקו ובחרו מיקרופון אחר`, "error");
    }
    if (s.micWarned && s.micPeak >= 0.001) { s.micWarned = false; setStatus(""); } // sound arrived after all
    s.view.meterBar.style.width = Math.min(100, rms * 400) + "%";
    s.view.meter.classList.toggle("open", open);
    return open ? chunk : new Int16Array(chunk.length);
  }

  // ---- Transcript --------------------------------------------------------
  function bubble(role) {
    const el = document.createElement("div");
    el.className = "vc-msg " + role;
    el.innerHTML = `<span class="vc-who">${role === "ai" ? ui.contact.name : "You"}</span><span class="vc-text"></span>`;
    ui.log.appendChild(el);
    return el;
  }
  function appendText(role, text) {
    if (!text) return;
    const key = role === "ai" ? "aiBubble" : "userBubble";
    if (!s[key]) s[key] = bubble(role);
    s[key].querySelector(".vc-text").textContent += text;
    s[key].scrollIntoView({ block: "nearest" });
  }

  // ---- Playback ----------------------------------------------------------
  // Streaming WSOLA time-stretch: overlap-adds 20 ms Hann frames taken from
  // the input at a smaller hop than they are written, picking each frame
  // within ±5 ms where it best matches the previous frame's continuation, so
  // speech gets slower without changing pitch.
  class Stretcher {
    constructor(speed) {
      this.N = 480; this.Hs = this.N / 2; this.Ha = Math.round(this.Hs * speed); this.tol = 120;
      this.win = Float32Array.from({ length: this.N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / this.N));
      this.buf = new Float32Array(0); this.base = 0; // buf[0] is absolute sample `base`
      this.next = 0; this.prev = -1; this.tail = new Float32Array(this.Hs);
    }
    push(input) {
      const merged = new Float32Array(this.buf.length + input.length);
      merged.set(this.buf); merged.set(input, this.buf.length);
      this.buf = merged;
      const { N, Hs, tol, win } = this, end = this.base + this.buf.length, out = [];
      const at = i => this.buf[i - this.base];
      while (this.next + tol + N <= end && (this.prev < 0 || this.prev + Hs + N <= end)) {
        let start = this.next;
        if (this.prev >= 0) {
          const target = this.prev + Hs;
          let best = -Infinity;
          for (let d = -tol; d <= tol; d++) {
            const c = this.next + d;
            if (c < this.base) continue;
            let sum = 0;
            for (let i = 0; i < N; i += 2) sum += at(c + i) * at(target + i);
            if (sum > best) { best = sum; start = c; }
          }
        }
        const frame = new Float32Array(Hs);
        for (let i = 0; i < Hs; i++) frame[i] = this.tail[i] + at(start + i) * win[i];
        for (let i = 0; i < Hs; i++) this.tail[i] = at(start + Hs + i) * win[Hs + i];
        out.push(frame);
        this.prev = start;
        this.next += this.Ha;
      }
      const keep = Math.max(this.base, Math.min(this.next - tol, this.prev < 0 ? this.next : this.prev + Hs));
      this.buf = this.buf.slice(keep - this.base);
      this.base = keep;
      return concat(out);
    }
    // End of a turn: release the last half-frame (it already fades out).
    flush() {
      const rest = this.tail;
      this.tail = new Float32Array(this.Hs);
      this.buf = new Float32Array(0); this.base = this.next = 0; this.prev = -1;
      return rest;
    }
  }

  function concat(parts) {
    const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return all;
  }

  function playChunk(b64) {
    const bin = atob(b64);
    const pcm = new Float32Array(bin.length >> 1);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = ((bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) << 16 >> 16) / 0x8000;
    }
    schedule(s.stretch.push(pcm));
  }

  function schedule(data) {
    if (!data.length) return;
    const buf = s.playCtx.createBuffer(1, data.length, OUT_RATE);
    buf.copyToChannel(data, 0);
    const src = s.playCtx.createBufferSource();
    src.buffer = buf;
    src.connect(s.playCtx.destination);
    if (s.recDest) src.connect(s.recDest);
    const now = s.playCtx.currentTime;
    s.nextPlayTime = Math.max(s.nextPlayTime, now + 0.05);
    src.start(s.nextPlayTime);
    s.nextPlayTime += buf.duration;
    s.sources.add(src);
    const session = s;
    src.onended = () => {
      if (s !== session) return;
      s.sources.delete(src);
      if (!s.sources.size) setStatus("אפשר לדבר");
    };
    setStatus("", "speaking");
  }

  // Barge-in: drop everything queued so the AI goes quiet immediately.
  function stopPlayback() {
    for (const src of s.sources) { try { src.stop(); } catch (e) {} }
    s.sources.clear();
    s.nextPlayTime = 0;
    s.stretch = new Stretcher(PLAYBACK_SPEED);
  }

  // ---- Server messages ---------------------------------------------------
  function onServerMessage(msg) {
    if (msg.setupComplete) {
      s.ready = true;
      if (s.startedAt) setStatus("אפשר לדבר");
      else if (!s.greetingReady) {
        // Ask for the greeting while it still rings; it plays at the pickup.
        s.held = [];
        send({ realtimeInput: { text: "(Your phone is ringing. You pick it up now and speak first: just a short, natural \"Hello?\", then wait for the caller.)" } });
      }
      return;
    }
    if (msg.sessionResumptionUpdate) {
      const u = msg.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) s.resumeHandle = u.newHandle;
      return;
    }
    if (msg.goAway) {
      // The connection (not the session) is about to end: resume on a new one.
      reconnect();
      return;
    }
    if (msg.voiceActivity && msg.voiceActivity.type === "ACTIVITY_START") {
      s.userBubble = null; // each utterance gets its own bubble
      return;
    }
    const c = msg.serverContent;
    if (!c) return;
    if (s.startedAt) { onServerContent(c); return; }
    s.held.push(c);
    if (c.modelTurn && (c.modelTurn.parts || []).some(p => p.inlineData && p.inlineData.data)) {
      s.greetingReady = true;
      tryAnswer();
    }
  }

  function onServerContent(c) {
    if (c.interrupted) {
      stopPlayback();
      if (s.aiBubble) s.aiBubble.classList.add("interrupted");
      s.aiBubble = null;
      setStatus("אפשר לדבר");
    }
    if (c.inputTranscription) appendText("user", c.inputTranscription.text);
    if (c.modelTurn || c.outputTranscription) s.userBubble = null; // user's turn is over
    for (const part of (c.modelTurn && c.modelTurn.parts) || []) {
      if (part.inlineData && part.inlineData.data) playChunk(part.inlineData.data);
    }
    if (c.outputTranscription) appendText("ai", c.outputTranscription.text);
    if (c.turnComplete) {
      if (!c.interrupted) schedule(s.stretch.flush());
      s.aiBubble = null;
    }
  }

  function send(obj) {
    if (s && s.ws && s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(obj));
  }

  // ---- Connection --------------------------------------------------------
  function connect() {
    const { token, apiVersion, setup } = s.auth;
    const url = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage." +
      `${apiVersion}.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    s.ws = ws;
    s.ready = false;
    ws.onopen = () => {
      ws.send(JSON.stringify({
        setup: { ...setup, sessionResumption: s.resumeHandle ? { handle: s.resumeHandle } : {} },
      }));
    };
    ws.onmessage = async ev => {
      if (!s || s.ws !== ws) return;
      const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
      if (!s || s.ws !== ws) return;
      try { onServerMessage(JSON.parse(text)); } catch (e) { console.error(e, text); }
    };
    ws.onclose = ev => {
      if (!s || s.ws !== ws) return; // an old connection we replaced on purpose
      if (s.resumeHandle && ev.code !== 1000 && s.reconnects < 3 && remaining() > 5) {
        reconnect();
      } else {
        const why = ev.reason ? ` (${ev.reason})` : ev.code !== 1000 ? ` (code ${ev.code})` : "";
        end(s.startedAt ? "השיחה נותקה" + why : "החיוג נכשל" + why, "error");
      }
    };
  }

  function reconnect() {
    if (!s || !s.resumeHandle) { end("החיבור הסתיים", "error"); return; }
    s.reconnects++;
    const old = s.ws;
    s.ws = null;
    try { old.close(); } catch (e) {}
    stopPlayback();
    setStatus("מתחבר מחדש…");
    connect();
  }

  function remaining() {
    return s.startedAt ? s.auth.maxSeconds - (Date.now() - s.startedAt) / 1000 : s.auth.maxSeconds;
  }

  function tick() {
    if (!s) return;
    const left = remaining();
    // Counts up like a phone; the last minute counts down.
    s.view.line.textContent = left <= 60 ? `נשארו ${fmt(left)}` : fmt((Date.now() - s.startedAt) / 1000);
    s.view.line.classList.toggle("low", left <= 60);
    if (left <= 0) end("נגמרו 10 הדקות — כל הכבוד!");
  }

  // ---- Recording ---------------------------------------------------------
  // The learner's mic and the partner's voice are mixed into one track in
  // playCtx (the mic is not routed to the speakers). The clip lives only in
  // memory and is replaced when the next conversation starts.
  function startRecording(session) {
    if (!("MediaRecorder" in window)) return;
    session.recDest = session.playCtx.createMediaStreamDestination();
    session.playCtx.createMediaStreamSource(session.stream).connect(session.recDest);
    const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(t => MediaRecorder.isTypeSupported(t)) || "";
    const recorder = new MediaRecorder(session.recDest.stream, type ? { mimeType: type } : {});
    const chunks = [];
    recorder.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
    recorder.onstop = () => {
      if (!chunks.length || !ui || ui !== session.ui || !ui.container.isConnected) return;
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      showRecording(URL.createObjectURL(blob), blob.type.includes("mp4") ? "m4a" : "webm");
    };
    recorder.start(1000);
    session.recorder = recorder;
  }

  function showRecording(url, ext) {
    clearRecording();
    ui.recUrl = url;
    ui.rec.innerHTML = `<span class="vc-label">הקלטת השיחה</span>
      <audio controls src="${url}"></audio>
      <a href="${url}" download="conversation.${ext}">הורדה</a>`;
  }

  function clearRecording() {
    if (!ui) return;
    if (ui.recUrl) URL.revokeObjectURL(ui.recUrl);
    ui.recUrl = null;
    ui.rec.textContent = "";
  }

  // ---- Start / stop ------------------------------------------------------
  async function start() {
    if (!ui) return;
    stopSample();
    clearRecording();
    ui.log.textContent = "";
    setStatus("");
    if (tabs) tabs.postMessage("started");
    // Create the audio contexts inside the click so Chrome lets them play.
    s = {
      micCtx: new AudioContext({ sampleRate: IN_RATE }),
      playCtx: new AudioContext({ sampleRate: OUT_RATE }),
      ui, sources: new Set(), nextPlayTime: 0, stretch: new Stretcher(PLAYBACK_SPEED), reconnects: 0,
      resumeHandle: null, startedAt: 0, micSince: 0, micPeak: 0, micWarned: false, noiseFloor: GATE_MIN, gateUntil: 0, aiBubble: null, userBubble: null,
      view: openCallScreen(), muted: false, timers: [], held: [], greetingReady: false, answerAt: 0,
    };
    const session = s;
    renderAccents();
    ui.mic.disabled = true;
    dial(session);
    try {
      // The mic first: the permission prompt may take longer than the token lives.
      // Chrome ignores an "ideal" deviceId, so ask for the chosen mic exactly
      // and fall back to the default if it was unplugged.
      const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
      const stream = await (prefs.micId
        ? navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: prefs.micId } } })
          .catch(e => e.name === "OverconstrainedError" || e.name === "NotFoundError"
            ? navigator.mediaDevices.getUserMedia({ audio }) : Promise.reject(e))
        : navigator.mediaDevices.getUserMedia({ audio }));
      if (s !== session) { stream.getTracks().forEach(t => t.stop()); return; }
      s.stream = stream;
      applyMute();
      s.micSince = performance.now();
      renderMics();

      let res;
      try {
        res = await fetch("api/live-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stage: ui.opts.stage, accent: prefs.accent, material: ui.opts.material || [] }),
        });
      } catch (e) {
        throw new Error("שיחה קולית עובדת רק דרך השרת המקומי (open.vbs)");
      }
      const auth = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(auth.error || `שגיאה ${res.status}`);
      if (s !== session) return;
      s.auth = auth;
      const workletUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
      await s.micCtx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);
      if (s !== session) return;
      const node = new AudioWorkletNode(s.micCtx, "pcm-capture");
      node.port.onmessage = ev => {
        if (s !== session) return;
        const pcm = gate(new Int16Array(ev.data));
        if (s.ready && s.startedAt) {
          send({ realtimeInput: { audio: { data: toBase64(pcm.buffer), mimeType: `audio/pcm;rate=${IN_RATE}` } } });
        }
      };
      s.micCtx.createMediaStreamSource(s.stream).connect(node);

      connect();
      s.noAnswerId = setTimeout(() => { if (s === session) end("אין מענה — נסו לחייג שוב", "error"); }, NO_ANSWER_MS);
    } catch (err) {
      const msg = err.name === "NotAllowedError" ? "אין הרשאה למיקרופון" : err.message;
      if (s === session) end(msg, "error");
    }
  }

  // quiet: leaving the page, so no hang-up tones and no "call ended" screen.
  function end(message = "", mode = "", quiet = false) {
    if (!s) return;
    const old = s;
    s = null;
    clearInterval(old.timerId);
    clearInterval(old.ringId);
    clearTimeout(old.answerId);
    clearTimeout(old.noAnswerId);
    old.timers.forEach(clearTimeout);
    if (old.lineOut) old.lineOut.disconnect();
    if (old.ws) { old.ws.onclose = null; try { old.ws.close(1000); } catch (e) {} }
    for (const src of old.sources) { try { src.stop(); } catch (e) {} }
    if (old.recorder && old.recorder.state !== "inactive") old.recorder.stop();
    if (old.stream) old.stream.getTracks().forEach(t => t.stop());
    old.micCtx.close().catch(() => {});
    const seconds = old.startedAt ? (Date.now() - old.startedAt) / 1000 : 0;
    old.ui.logHome.appendChild(old.ui.log);
    const close = () => { old.view.root.remove(); old.playCtx.close().catch(() => {}); };
    if (quiet) close();
    else {
      const now = old.playCtx.currentTime;
      for (let i = 0; i < 3; i++) tone(old.playCtx, old.playCtx.destination, [400], now + 0.05 + i * 0.4, 0.2, 0.12);
      old.view.root.classList.remove("ringing", "speaking");
      old.view.root.querySelectorAll("button").forEach(b => { b.disabled = true; });
      old.view.line.textContent = "השיחה הסתיימה";
      old.view.status.textContent = "";
      setTimeout(close, 1300);
    }
    if (!ui || !ui.container.isConnected) return;
    ui.mic.disabled = false;
    renderAccents();
    setStatus(message || (seconds ? `השיחה הסתיימה · ${fmt(seconds)}` : READY), mode);
  }

  window.VoiceChat = { mount, stop: () => { stopSample(); end("", "", true); } };
})();
