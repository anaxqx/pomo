const DEFAULT_LOCAL_PLAN_MODEL = "pomo-eval-qwen";
const DEFAULT_LOCAL_PLAN_ENDPOINT = "http://127.0.0.1:12437/v1/chat/completions";

async function requestLocalPlanningJson({ endpoint, fetchImpl, timeout, model, messages, maxTokens = 512,
  maxResponseChars = Infinity }) {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username || url.password) throw new Error("Expected a loopback HTTP model endpoint.");
  const response = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: maxTokens, stream: false }),
  });
  if (!response.ok) throw new Error("The local planning model is unavailable.");
  const result = await response.json();
  const raw = result?.choices?.[0]?.message?.content;
  if (typeof raw !== "string" || raw.length > maxResponseChars) throw new Error("Missing structured planning response.");
  const content = raw.replace(/^\s*<think>[\s\S]*?<\/think>/u, "").trim()
    .replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/iu, "$1");
  return JSON.parse(content);
}

module.exports = { DEFAULT_LOCAL_PLAN_MODEL, DEFAULT_LOCAL_PLAN_ENDPOINT, requestLocalPlanningJson };
