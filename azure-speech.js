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
  const savedCode = () => { try { return localStorage.getItem(CODE_KEY) || ""; } catch (e) { return ""; } };
  const usable = () => !!TOKEN_URL && (LOCAL || !!savedCode());
  const TOKEN_REUSE_MS = 8 * 60 * 1000;
  const RETRY_AFTER_MS = 10 * 60 * 1000; // after a failure, how long the browser mic is used
  const NO_SPEECH_MS = 10 * 1000;        // silence also counts against the free hours
  const MAX_LISTEN_MS = 45 * 1000;
  const PAUSE_MS = 1200;                 // learners pause between words
  let sdkReady = null;
  let token = null;
  let brokenUntil = 0;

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
    if (token && Date.now() - token.at < TOKEN_REUSE_MS) return token;
    const resp = await fetch(TOKEN_URL, {
      method: "POST",
      headers: LOCAL ? {} : { "x-app-code": savedCode() },
      signal: AbortSignal.timeout(5000)
    });
    if (!resp.ok) throw Object.assign(new Error("token " + resp.status), { status: resp.status });
    return (token = { ...(await resp.json()), at: Date.now() });
  }

  function markBroken() { token = null; brokenUntil = Date.now() + RETRY_AFTER_MS; }

  class Recognizer extends EventTarget {
    constructor(sdk, tok, lang) {
      super();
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
      const S = this.sdk;
      const config = S.SpeechConfig.fromAuthorizationToken(this.tok.token, this.tok.region);
      config.speechRecognitionLanguage = this.lang;
      config.outputFormat = S.OutputFormat.Detailed;
      config.setProperty(S.PropertyId.Speech_SegmentationSilenceTimeoutMs, String(PAUSE_MS));
      const audio = track ? S.AudioConfig.fromStreamInput(new MediaStream([track])) : S.AudioConfig.fromDefaultMicrophoneInput();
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
        this.emit("error", { error: "no-speech" });
        this.finish();
      }, NO_SPEECH_MS));
      this.timers.push(setTimeout(() => this.stop(), MAX_LISTEN_MS));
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
    flush() { this.rec.stopContinuousRecognitionAsync(() => this.finish(), () => this.finish()); }
    abort() { this.finish(); }
    finish() {
      if (this.ended) return;
      this.ended = true;
      this.timers.forEach(clearTimeout);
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
      try {
        const [sdk, tok] = await Promise.all([loadSdk(), getToken()]);
        return new Recognizer(sdk, tok, lang);
      } catch (e) {
        markBroken();
        return null;
      }
    },
    get available() { return usable(); },
    needsCode: !LOCAL && !!TOKEN_URL,
    hasCode: () => !!savedCode(),
    // Saves the code only if it works. Returns "ok", "wrong" or "failed".
    async setCode(code) {
      const before = savedCode();
      const put = c => { try { c ? localStorage.setItem(CODE_KEY, c) : localStorage.removeItem(CODE_KEY); } catch (e) {} };
      token = null;
      put(code.trim());
      try {
        await getToken();
        brokenUntil = 0;
        return "ok";
      } catch (e) {
        put(before);
        return e.status === 401 ? "wrong" : "failed";
      }
    }
  };
})();
