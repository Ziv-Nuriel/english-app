// Azure Speech as a drop-in for the browser's SpeechRecognition: same events
// (start, audiostart, speechstart, result, error, end) and start/stop/abort.
// The page never sees the Azure key: the server hands out a 10-minute token.
// AzureSpeech.create(lang) resolves to null when Azure can't be used, and the
// caller then uses the browser's own recognizer.
const AzureSpeech = (() => {
  // The computer uses the local server. The GitHub Pages site has no server, so
  // it asks the Worker in speech-worker/, which wants the learner's personal code.
  const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
  const WORKER_URL = "https://english-app-speech.speech-worker.workers.dev/";
  const TOKEN_URL = LOCAL ? "/api/speech-token" : WORKER_URL;
  const CODE_KEY = "azureSpeechCode";
  const USED_KEY = "azureSpeechUsed"; // seconds not reported yet
  const MIN_LEFT = 5;                 // seconds; less than this counts as used up
  const memory = {};                  // when the browser blocks localStorage
  const read = k => { try { return localStorage.getItem(k) || memory[k] || ""; } catch (e) { return memory[k] || ""; } };
  const write = (k, v) => { memory[k] = v; try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) {} };
  const savedCode = () => read(CODE_KEY);
  let sdkReady = null;
  let token = null;
  let brokenUntil = 0;
  const usable = () => !!TOKEN_URL && (LOCAL || !!savedCode());
  const TOKEN_REUSE_MS = 8 * 60 * 1000;
  const RETRY_AFTER_MS = 10 * 60 * 1000; // after a failure, how long the browser mic is used
  const NO_SPEECH_MS = 10 * 1000;        // silence also counts against the free hours
  const MAX_LISTEN_MS = 45 * 1000;
  const PAUSE_MS = 1200;                 // learners pause between words

  function loadSdk() {
    return sdkReady || (sdkReady = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/azure-speech-sdk.min.js";
      s.onload = () => window.SpeechSDK ? resolve(window.SpeechSDK) : reject(new Error("no SDK"));
      s.onerror = () => { sdkReady = null; s.remove(); reject(new Error("SDK failed to load")); };
      document.head.appendChild(s);
    }));
  }

  async function getToken() {
    if (token && Date.now() - token.at < TOKEN_REUSE_MS && !(token.left !== null && token.left < MIN_LEFT)) return token;
    token = null;
    const resp = await ask("");
    if (!resp.ok) throw Object.assign(new Error("token " + resp.status), { status: resp.status });
    return (token = { left: null, ...(await resp.json()), at: Date.now() });
  }

  // Every request also reports the seconds used since the last one. If it does
  // not arrive, they stay saved on the device and go with the next request.
  async function ask(path) {
    if (LOCAL) return fetch(TOKEN_URL, { method: "POST", signal: AbortSignal.timeout(5000) });
    const headers = { "x-app-code": savedCode() };
    const used = Number(read(USED_KEY)) || 0;
    if (used) { headers["x-app-used"] = String(used); write(USED_KEY, ""); }
    const giveBack = () => { if (used) write(USED_KEY, String(Math.round(10 * ((Number(read(USED_KEY)) || 0) + used)) / 10)); };
    try {
      const resp = await fetch(TOKEN_URL + path, { method: "POST", headers, keepalive: true, signal: AbortSignal.timeout(5000) });
      if (resp.status >= 500) giveBack();
      return resp;
    } catch (e) { giveBack(); throw e; }
  }

  // Only codes with a monthly limit are counted.
  function addUsed(tok, seconds) {
    if (tok.left === null || !(seconds > 0)) return;
    tok.left -= seconds;
    write(USED_KEY, String(Math.round(10 * ((Number(read(USED_KEY)) || 0) + seconds)) / 10));
    ask("used").then(r => r.ok ? r.json() : null).then(b => { if (b && b.left !== null) tok.left = Math.min(tok.left, b.left); }).catch(() => {});
  }

  function useCode(code) {
    token = null;
    brokenUntil = 0;
    write(USED_KEY, "");
    write(CODE_KEY, code);
  }

  // A personal link ends with #mic=<code>: the code is saved on the device and
  // taken out of the address.
  function takeCodeFromLink() {
    const m = /^#mic=([a-z0-9]{8,40})$/i.exec(location.hash);
    if (!m) return;
    history.replaceState(history.state, "", location.pathname + location.search);
    if (!LOCAL && m[1] !== savedCode()) useCode(m[1]);
  }
  takeCodeFromLink();
  window.addEventListener("hashchange", takeCodeFromLink);

  // Phones: the page opens the mic itself, right in the tap, instead of leaving
  // it to the SDK. What is said while Azure is still connecting is kept, and the
  // sound level tells a dead mic from a quiet learner.
  const RATE = 16000;
  const DEAD_MIC_MS = 3000;
  const CAPTURE = `registerProcessor("azure-capture", class extends AudioWorkletProcessor {
    constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; }
    process(inputs) {
      const ch = inputs[0][0];
      if (ch) for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = Math.max(-1, Math.min(1, ch[i])) * 32767;
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice().buffer); this.n = 0; }
      }
      return true;
    }
  })`;
  class PhoneMic {
    constructor() {
      this.chunks = []; this.sink = null; this.count = 0; this.peak = 0; this.closed = false;
      this.ctx = new AudioContext({ sampleRate: RATE });
      this.ctx.resume().catch(() => {});
      this.ready = this.open();
      this.ready.catch(() => {});
    }
    async open() {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      this.stream = stream;
      if (this.closed) { this.stopTracks(); return; }
      const url = URL.createObjectURL(new Blob([CAPTURE], { type: "text/javascript" }));
      try { await this.ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      if (this.closed) return;
      this.node = new AudioWorkletNode(this.ctx, "azure-capture");
      this.node.port.onmessage = e => {
        if (this.closed) return;
        this.count++;
        for (const v of new Int16Array(e.data)) if (Math.abs(v) > this.peak) this.peak = Math.abs(v);
        if (this.sink) this.sink.write(e.data); else this.chunks.push(e.data);
      };
      this.ctx.createMediaStreamSource(stream).connect(this.node).connect(this.ctx.destination); // its output is silent
    }
    pipe(sink) { this.chunks.forEach(c => sink.write(c)); this.chunks = []; this.sink = sink; }
    stopTracks() { if (this.stream) this.stream.getTracks().forEach(t => t.stop()); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.stopTracks();
      this.ctx.close().catch(() => {});
    }
    info() { return `ctx:${this.ctx.state} chunks:${this.count} peak:${this.peak}`; }
  }

  function markBroken() { token = null; brokenUntil = Date.now() + RETRY_AFTER_MS; }

  class Recognizer extends EventTarget {
    constructor(sdk, tok, lang, mic) {
      super();
      this.mic = mic; // PhoneMic, or null on a computer
      this.isAzure = true;
      this.lang = lang;
      this.sdk = sdk;
      this.tok = tok;
      this.ended = false;
      this.stopping = false;
      this.started = false;
      this.timers = [];
    }
    emit(type, props) {
      const e = Object.assign(new Event(type), props);
      if (typeof this["on" + type] === "function") this["on" + type](e);
      this.dispatchEvent(e);
    }
    emitResult(transcript, confidence, isFinal) {
      const result = [{ transcript, confidence }];
      result.isFinal = isFinal;
      this.emit("result", { results: [result], resultIndex: 0 });
    }
    start(track) {
      if (!this.mic) return this.listen(track);
      this.mic.ready.then(() => { if (!this.ended) this.listen(); }, err => this.fail(err));
    }
    listen(track) {
      const S = this.sdk;
      this.listenedFrom = Date.now();
      const config = S.SpeechConfig.fromAuthorizationToken(this.tok.token, this.tok.region);
      config.speechRecognitionLanguage = this.lang;
      config.outputFormat = S.OutputFormat.Detailed;
      config.setProperty(S.PropertyId.Speech_SegmentationSilenceTimeoutMs, String(PAUSE_MS));
      let push = null;
      if (this.mic) {
        push = S.AudioInputStream.createPushStream(S.AudioStreamFormat.getWaveFormatPCM(RATE, 16, 1));
        this.mic.pipe(push);
        // Nothing but zeros comes in: the browser's recognizer takes over.
        this.timers.push(setTimeout(() => { if (!this.mic.peak) this.fail("dead mic"); }, DEAD_MIC_MS));
      }
      const audio = push ? S.AudioConfig.fromStreamInput(push) : track ? S.AudioConfig.fromStreamInput(new MediaStream([track])) : S.AudioConfig.fromDefaultMicrophoneInput();
      const rec = this.rec = new S.SpeechRecognizer(config, audio);
      let spoke = false;
      const speech = () => { if (!spoke) { spoke = true; this.emit("speechstart"); } };
      rec.recognizing = (_, e) => {
        if (this.ended || !e.result.text) return;
        speech();
        if (this.interimResults) this.emitResult(e.result.text, 0, false);
      };
      rec.recognized = (_, e) => {
        if (this.ended || e.result.reason !== S.ResultReason.RecognizedSpeech || !e.result.text) return;
        speech();
        let best = {};
        try { best = JSON.parse(e.result.json).NBest[0] || {}; } catch (err) {}
        // Azure writes numbers as digits ("2 dogs"); the exercises use words.
        const text = /\d/.test(e.result.text) && best.Lexical ? best.Lexical : e.result.text;
        this.emitResult(text, best.Confidence || 0, true);
        this.finish();
      };
      rec.canceled = (_, e) => {
        if (this.ended) return;
        if (e.reason === S.CancellationReason.Error) this.fail(e.errorDetails);
        else this.finish();
      };
      rec.sessionStopped = () => this.finish();
      this.timers.push(setTimeout(() => {
        if (spoke || this.ended) return;
        if (this.mic) markBroken(); // on a phone, the next try uses the browser's recognizer
        this.emit("error", { error: "no-speech" });
        this.finish();
      }, NO_SPEECH_MS));
      this.timers.push(setTimeout(() => this.stop(), MAX_LISTEN_MS));
      // The month's minutes end now: keep what was said, or let the browser's recognizer take over.
      if (this.tok.left !== null) this.timers.push(setTimeout(() => spoke ? this.stop() : this.fail("minutes used up"), this.tok.left * 1000));
      rec.startContinuousRecognitionAsync(() => {
        if (this.ended) return;
        this.started = true;
        this.emit("start");
        this.emit("audiostart");
        if (this.stopping) this.flush();
      }, err => this.fail(err));
    }
    fail(details) {
      if (this.ended) return;
      // The learner refused the mic: nothing is wrong with Azure.
      if (/NotAllowedError|Permission denied/i.test(String(details))) {
        this.emit("error", { error: "not-allowed" });
        this.finish();
        return;
      }
      markBroken();
      this.emit("error", { error: "azure-failed", message: String(details || "") });
      this.finish();
    }
    // Azure still sends the final text of what was said before the stop.
    stop() {
      if (this.ended || this.stopping) return;
      this.stopping = true;
      if (this.started) this.flush();
      this.timers.push(setTimeout(() => this.finish(), 3000));
    }
    diag() { return this.mic ? this.mic.info() : ""; }
    flush() { this.rec.stopContinuousRecognitionAsync(() => this.finish(), () => this.finish()); }
    abort() { this.finish(); }
    finish() {
      if (this.ended) return;
      this.ended = true;
      this.timers.forEach(clearTimeout);
      if (this.mic) this.mic.close();
      if (this.listenedFrom) addUsed(this.tok, this.mic ? this.mic.count / 10 : (Date.now() - this.listenedFrom) / 1000);
      const rec = this.rec;
      if (rec) {
        const close = () => { try { rec.close(); } catch (e) {} };
        try { rec.stopContinuousRecognitionAsync(close, close); } catch (e) { close(); }
      }
      // Later, like the browser's recognizer: callers set state right after stop()/abort().
      setTimeout(() => this.emit("end"), 0);
    }
  }

  return {
    async create(lang) {
      if (!usable() || Date.now() < brokenUntil) return null;
      let mic = null;
      try {
        if (IS_MOBILE) mic = new PhoneMic(); // before any await, so it is still inside the tap
        const [sdk, tok] = await Promise.all([loadSdk(), getToken()]);
        return new Recognizer(sdk, tok, lang, mic);
      } catch (e) {
        if (mic) mic.close(); // the browser's recognizer needs the mic
        markBroken();
        return null;
      }
    },
    get available() { return usable(); },
    needsCode: !LOCAL && !!TOKEN_URL,
    hasCode: () => !!savedCode(),
    removeCode() { useCode(""); },
    // For the settings: { state: "ok" | "wrong" | "used-up" | "failed", left }
    async check() {
      try { return { state: "ok", left: (await getToken()).left }; }
      catch (e) { return { state: e.status === 401 ? "wrong" : e.status === 429 ? "used-up" : "failed" }; }
    },
    // Saves the code only if it is a real one. Returns the state from check().
    async setCode(code) {
      const before = savedCode();
      useCode(code.trim());
      const { state } = await this.check();
      if (state === "wrong" || state === "failed") useCode(before);
      return state;
    }
  };
})();
