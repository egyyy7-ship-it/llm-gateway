/**
 * Virtual API keys. The secret is shown once at creation; only its SHA-256 hash is stored.
 * (Keys are 256-bit random values, so a fast hash is appropriate - unlike user passwords.)
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  allowedModels: string[] | null;
  rpm: number | null;
  monthlyBudgetUsd: number | null;
  createdAt: number;
  revokedAt: number | null;
}

export interface CreateKeyInput {
  name: string;
  allowedModels?: string[] | null;
  rpm?: number | null;
  monthlyBudgetUsd?: number | null;
}

interface Row {
  id: string;
  name: string;
  prefix: string;
  allowed_models: string | null;
  rpm: number | null;
  monthly_budget_usd: number | null;
  created_at: number;
  revoked_at: number | null;
}

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

function toRecord(row: Row): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    allowedModels: row.allowed_models ? (JSON.parse(row.allowed_models) as string[]) : null,
    rpm: row.rpm,
    monthlyBudgetUsd: row.monthly_budget_usd,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

export class KeyStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: CreateKeyInput): { record: ApiKeyRecord; secret: string } {
    const secret = `gwk_${randomBytes(32).toString("base64url")}`;
    const row: Row = {
      id: `key_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      name: input.name,
      prefix: secret.slice(0, 12),
      allowed_models: input.allowedModels?.length ? JSON.stringify(input.allowedModels) : null,
      rpm: input.rpm ?? null,
      monthly_budget_usd: input.monthlyBudgetUsd ?? null,
      created_at: this.now(),
      revoked_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO api_keys (id, name, prefix, hash, allowed_models, rpm, monthly_budget_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.prefix,
        hash(secret),
        row.allowed_models,
        row.rpm,
        row.monthly_budget_usd,
        row.created_at,
      );
    return { record: toRecord(row), secret };
  }

  /** Returns the active key for a presented secret, or null. */
  verify(secret: string | undefined): ApiKeyRecord | null {
    if (!secret?.startsWith("gwk_") || secret.length > 200) return null;
    const row = this.db
      .prepare("SELECT * FROM api_keys WHERE hash = ? AND revoked_at IS NULL")
      .get(hash(secret)) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  list(): ApiKeyRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM api_keys ORDER BY created_at DESC")
      .all() as unknown as Row[];
    return rows.map(toRecord);
  }

  revoke(id: string): boolean {
    const result = this.db
      .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(this.now(), id);
    return Number(result.changes) > 0;
  }
}
