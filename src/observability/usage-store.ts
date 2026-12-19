/** Request log and aggregate statistics (prompts and completions are never stored). */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface RequestLogEntry {
  id?: string;
  ts: number;
  keyId: string | null;
  alias: string;
  provider: string | null;
  model: string | null;
  status: "ok" | "error";
  httpStatus: number;
  errorCode: string | null;
  attempts: number;
  fallback: boolean;
  stream: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  estimated: boolean;
  costUsd: number | null;
  latencyMs: number;
  ttftMs: number | null;
}

interface Row {
  id: string;
  ts: number;
  key_id: string | null;
  alias: string;
  provider: string | null;
  model: string | null;
  status: "ok" | "error";
  http_status: number;
  error_code: string | null;
  attempts: number;
  fallback: number;
  stream: number;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated: number;
  cost_usd: number | null;
  latency_ms: number;
  ttft_ms: number | null;
}

export interface GroupStats {
  name: string;
  requests: number;
  errors: number;
  errorRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface Stats {
  windowMs: number;
  totals: GroupStats & { fallbacks: number; retries: number; avgTtftMs: number | null };
  byModel: GroupStats[];
  byProvider: GroupStats[];
  byKey: GroupStats[];
  timeseries: { ts: number; requests: number; errors: number; p95LatencyMs: number }[];
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))] ?? 0;
}

function group(name: string, rows: Row[]): GroupStats {
  const latencies = rows.map((r) => r.latency_ms).sort((a, b) => a - b);
  const errors = rows.filter((r) => r.status === "error").length;
  return {
    name,
    requests: rows.length,
    errors,
    errorRate: rows.length ? errors / rows.length : 0,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    inputTokens: rows.reduce((s, r) => s + (r.input_tokens ?? 0), 0),
    outputTokens: rows.reduce((s, r) => s + (r.output_tokens ?? 0), 0),
    costUsd: Math.round(rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0) * 1e6) / 1e6,
  };
}

function groupBy(rows: Row[], key: (r: Row) => string | null): GroupStats[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const k = key(row) ?? "(none)";
    groups.set(k, [...(groups.get(k) ?? []), row]);
  }
  return [...groups].map(([k, v]) => group(k, v)).sort((a, b) => b.requests - a.requests);
}

export class UsageStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  record(entry: RequestLogEntry): string {
    const id = entry.id ?? `req_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    this.db
      .prepare(
        `INSERT INTO requests (id, ts, key_id, alias, provider, model, status, http_status, error_code,
          attempts, fallback, stream, input_tokens, output_tokens, estimated, cost_usd, latency_ms, ttft_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.ts,
        entry.keyId,
        entry.alias,
        entry.provider,
        entry.model,
        entry.status,
        entry.httpStatus,
        entry.errorCode,
        entry.attempts,
        entry.fallback ? 1 : 0,
        entry.stream ? 1 : 0,
        entry.inputTokens,
        entry.outputTokens,
        entry.estimated ? 1 : 0,
        entry.costUsd,
        entry.latencyMs,
        entry.ttftMs,
      );
    return id;
  }

  recent(limit = 50, filter: { status?: string; alias?: string } = {}): Row[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.alias) {
      where.push("alias = ?");
      params.push(filter.alias);
    }
    const sql = `SELECT * FROM requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params, Math.min(limit, 500)) as unknown as Row[];
  }

  /** Spend for a key in the current calendar month (UTC). */
  monthToDateSpend(keyId: string): number {
    const now = new Date(this.now());
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS spend FROM requests WHERE key_id = ? AND ts >= ?",
      )
      .get(keyId, monthStart) as { spend: number };
    return row.spend;
  }

  stats(windowMs: number, buckets = 30): Stats {
    const since = this.now() - windowMs;
    const rows = this.db
      .prepare("SELECT * FROM requests WHERE ts >= ? ORDER BY ts")
      .all(since) as unknown as Row[];
    const totals = group("all", rows);
    const ttfts = rows.map((r) => r.ttft_ms).filter((v): v is number => v !== null);
    const bucketMs = Math.max(1000, Math.ceil(windowMs / buckets));
    const series = new Map<number, Row[]>();
    for (let i = 0; i < buckets; i++) series.set(since + i * bucketMs, []);
    for (const row of rows) {
      const start =
        since + Math.min(buckets - 1, Math.floor((row.ts - since) / bucketMs)) * bucketMs;
      series.get(start)?.push(row);
    }
    return {
      windowMs,
      totals: {
        ...totals,
        fallbacks: rows.filter((r) => r.fallback).length,
        retries: rows.reduce((s, r) => s + Math.max(0, r.attempts - 1), 0),
        avgTtftMs: ttfts.length
          ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length)
          : null,
      },
      byModel: groupBy(rows, (r) => r.alias),
      byProvider: groupBy(rows, (r) => r.provider),
      byKey: groupBy(rows, (r) => r.key_id),
      timeseries: [...series].map(([ts, rs]) => ({
        ts,
        requests: rs.length,
        errors: rs.filter((r) => r.status === "error").length,
        p95LatencyMs: percentile(
          rs.map((r) => r.latency_ms).sort((a, b) => a - b),
          95,
        ),
      })),
    };
  }
}
