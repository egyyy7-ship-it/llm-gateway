/**
 * Create a gateway API key through the admin API.
 *
 *   GATEWAY_ADMIN_TOKEN=... npm run keys:create -- --name my-app [--rpm 120] [--budget 50] [--models smart,fast]
 */
const base = process.env.GATEWAY_URL ?? "http://127.0.0.1:8787";
const token = process.env.GATEWAY_ADMIN_TOKEN;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  if (!token) throw new Error("Set GATEWAY_ADMIN_TOKEN");
  const name = arg("name");
  if (!name) throw new Error("--name is required");
  const body: Record<string, unknown> = { name };
  if (arg("rpm")) body.rpm = Number(arg("rpm"));
  if (arg("budget")) body.monthlyBudgetUsd = Number(arg("budget"));
  if (arg("models")) body.allowedModels = arg("models")?.split(",");
  const res = await fetch(`${base}/admin/keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as {
    secret?: string;
    key?: { id: string };
    error?: { message: string };
  };
  if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  console.log(`Created ${data.key?.id}. Secret (shown once): ${data.secret}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
