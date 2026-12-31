// The GitHub Pages site has no server, so this Worker keeps the Azure key and
// hands the page a short-lived token. Only a device that knows the personal
// access code gets one, so strangers can't use up the free hours.
const digest = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

async function sameText(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// The code's owner: "owner" (no limit), a friend's id, or null.
async function whoHas(code, env) {
  let friends = {};
  try { friends = JSON.parse(env.FRIEND_CODES || "{}"); } catch (e) {}
  let who = null;
  for (const [id, c] of [["owner", env.ACCESS_CODE], ...Object.entries(friends)]) {
    if (await sameText(code, c)) who = id;
  }
  return who;
}

// One per friend's code: how many seconds were used this month. The page
// reports them after each recording (the sound goes straight to Azure).
export class Usage {
  constructor(state) { this.storage = state.storage; }
  async fetch(request) {
    const add = Number(new URL(request.url).searchParams.get("add")) || 0;
    const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit" }).format(new Date());
    const saved = await this.storage.get("usage");
    const usage = saved && saved.month === month ? saved : { month, seconds: 0 };
    if (add > 0) {
      usage.seconds += add;
      await this.storage.put("usage", usage);
    }
    return Response.json(usage);
  }
}

export default {
  async fetch(request, env) {
    const headers = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "x-app-code, x-app-used",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
      "Cache-Control": "no-store"
    };
    const send = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });
    if (request.headers.get("origin") !== env.ALLOWED_ORIGIN) return send(403, { error: "Forbidden origin" });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return send(405, { error: "Use POST" });
    // Closed until both secrets are set.
    if (!env.ACCESS_CODE || !env.AZURE_SPEECH_KEY) return send(503, { error: "Not set up yet" });
    const code = request.headers.get("x-app-code") || "";
    const who = await whoHas(code, env);
    if (!who) return send(401, { error: "Wrong code" });
    try {
      let left = null; // seconds; null = no limit
      if (who !== "owner") {
        const used = Math.min(3600, Math.max(0, Number(request.headers.get("x-app-used")) || 0));
        const counter = env.USAGE.get(env.USAGE.idFromName(code));
        const usage = await (await counter.fetch("https://usage/?add=" + used)).json();
        left = Math.max(0, Number(env.FRIEND_MINUTES) * 60 - usage.seconds);
      }
      if (new URL(request.url).pathname === "/used") return send(200, { left });
      if (left !== null && left < 5) return send(429, { error: "Monthly minutes used up", left });
      const resp = await fetch(`https://${env.AZURE_SPEECH_REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
        method: "POST",
        headers: { "Ocp-Apim-Subscription-Key": env.AZURE_SPEECH_KEY }
      });
      if (!resp.ok) return send(502, { error: "Azure refused: " + resp.status });
      return send(200, { token: await resp.text(), region: env.AZURE_SPEECH_REGION, left });
    } catch (e) {
      return send(502, { error: "Azure Speech is not reachable" });
    }
  }
};
