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

export default {
  async fetch(request, env) {
    const headers = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "x-app-code",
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
    if (!await sameText(request.headers.get("x-app-code") || "", env.ACCESS_CODE)) return send(401, { error: "Wrong code" });
    try {
      const resp = await fetch(`https://${env.AZURE_SPEECH_REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
        method: "POST",
        headers: { "Ocp-Apim-Subscription-Key": env.AZURE_SPEECH_KEY }
      });
      if (!resp.ok) return send(502, { error: "Azure refused: " + resp.status });
      return send(200, { token: await resp.text(), region: env.AZURE_SPEECH_REGION });
    } catch (e) {
      return send(502, { error: "Azure Speech is not reachable" });
    }
  }
};
