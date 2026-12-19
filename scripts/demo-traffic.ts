/**
 * Generate realistic traffic against a running gateway (intended for config/gateway.demo.json).
 *
 *   GATEWAY_ADMIN_TOKEN=... npm run demo:traffic -- --minutes 5
 *
 * Creates three API keys, then sends a mix of streaming and non-streaming requests across the
 * configured models with a varying request rate, so the dashboard shows retries, fallbacks and
 * circuit-breaker behaviour from real requests.
 */
const base = process.env.GATEWAY_URL ?? "http://127.0.0.1:8787";
const adminToken = process.env.GATEWAY_ADMIN_TOKEN;
const minutesArg = process.argv.indexOf("--minutes");
const minutes = minutesArg > -1 ? Number(process.argv[minutesArg + 1]) : 3;

const PROMPTS = [
  "Summarize the incident timeline for the checkout outage",
  "Draft a polite reply to a customer asking for a refund",
  "Classify this support ticket: printer not connecting to Wi-Fi",
  "Extract the invoice number and total from the attached text",
  "Explain the difference between retries and fallbacks",
  "Translate the release notes into Indonesian",
  "Write a SQL query for monthly active users",
];
const MIX: [string, number][] = [
  ["smart", 0.42],
  ["fast", 0.36],
  ["tiny", 0.08],
  ["experimental", 0.12],
  ["does-not-exist", 0.02],
];

function pick<T>(items: [T, number][]): T {
  let r = Math.random();
  for (const [item, weight] of items) {
    r -= weight;
    if (r < 0) return item;
  }
  return items[0]?.[0] as T;
}

async function createKey(body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/admin/keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`creating key failed: HTTP ${res.status}`);
  return ((await res.json()) as { secret: string }).secret;
}

async function send(key: string, counters: Map<string, number>): Promise<void> {
  const model = pick(MIX);
  const stream = Math.random() < 0.3;
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream,
      messages: [
        { role: "system", content: "You are a concise assistant." },
        { role: "user", content: PROMPTS[Math.floor(Math.random() * PROMPTS.length)] },
      ],
    }),
  });
  await res.arrayBuffer(); // drain (also for SSE)
  const label = `${res.status}`;
  counters.set(label, (counters.get(label) ?? 0) + 1);
}

async function main(): Promise<void> {
  if (!adminToken) throw new Error("Set GATEWAY_ADMIN_TOKEN");
  const keys = await Promise.all([
    createKey({ name: "web-app", rpm: 600 }),
    createKey({ name: "batch-jobs", monthlyBudgetUsd: 25 }),
    createKey({ name: "internal-tools", allowedModels: ["fast", "tiny", "experimental"] }),
  ]);
  const counters = new Map<string, number>();
  const end = Date.now() + minutes * 60_000;
  let sent = 0;
  while (Date.now() < end) {
    // Request rate varies over time (a gentle wave plus noise) so charts are not flat.
    const phase = ((end - Date.now()) / 60_000) * Math.PI;
    const burst = 2 + Math.round(3 * (1 + Math.sin(phase)) * Math.random());
    const key = keys[Math.floor(Math.random() * keys.length)] ?? keys[0];
    if (!key) break;
    await Promise.all(
      Array.from({ length: burst }, () => send(key, counters).catch(() => undefined)),
    );
    sent += burst;
    await new Promise((r) => setTimeout(r, 900 + Math.random() * 900));
  }
  console.log(`sent ${sent} requests:`, Object.fromEntries(counters));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
