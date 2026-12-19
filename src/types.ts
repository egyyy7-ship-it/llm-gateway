/**
 * Public wire format (OpenAI-compatible chat completions) and the provider-neutral internal model.
 */
import { z } from "zod";

const textPart = z.object({ type: z.literal("text"), text: z.string() });

export const chatMessageSchema = z.object({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string(), z.array(textPart).min(1)]),
  name: z.string().max(64).optional(),
});

export const chatRequestSchema = z.object({
  model: z.string().min(1).max(200),
  messages: z.array(chatMessageSchema).min(1).max(1000),
  max_tokens: z.number().int().positive().max(128_000).optional(),
  max_completion_tokens: z.number().int().positive().max(128_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  reasoning_effort: z.enum(["low", "medium", "high"]).optional(),
  user: z.string().max(256).optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** Request fields that are part of the OpenAI API but not supported by this gateway (yet). */
export const UNSUPPORTED_FIELDS = ["tools", "functions", "tool_choice", "function_call", "n"];

export type Role = "user" | "assistant";

export interface NormalizedRequest {
  system?: string;
  messages: { role: Role; content: string }[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  reasoningEffort?: "low" | "medium" | "high";
}

export type FinishReason = "stop" | "length" | "content_filter" | "tool_calls";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** True when a provider did not report usage and tokens were estimated from text length. */
  estimated?: boolean;
}

export interface CompletionResult {
  text: string;
  finishReason: FinishReason;
  usage: Usage;
  /** Model that actually served the request (may differ from the requested one). */
  model: string;
}

export type StreamEvent =
  | { type: "delta"; text: string }
  | { type: "done"; finishReason: FinishReason; usage: Usage; model: string };

function partsToText(content: string | { type: "text"; text: string }[]): string {
  return typeof content === "string" ? content : content.map((p) => p.text).join("");
}

/**
 * Convert the OpenAI message list to the internal form: system/developer messages are merged into
 * one system prompt; consecutive same-role turns are joined (Anthropic requires alternation).
 */
export function normalizeRequest(req: ChatRequest): NormalizedRequest {
  const systemParts: string[] = [];
  const messages: { role: Role; content: string }[] = [];
  for (const m of req.messages) {
    const text = partsToText(m.content);
    if (m.role === "system" || m.role === "developer") {
      systemParts.push(text);
      continue;
    }
    const last = messages.at(-1);
    if (last && last.role === m.role) {
      last.content = `${last.content}\n\n${text}`;
    } else {
      messages.push({ role: m.role, content: text });
    }
  }
  const stop = req.stop === undefined ? undefined : Array.isArray(req.stop) ? req.stop : [req.stop];
  const normalized: NormalizedRequest = { messages };
  if (systemParts.length) normalized.system = systemParts.join("\n\n");
  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  if (maxTokens !== undefined) normalized.maxTokens = maxTokens;
  if (req.temperature !== undefined) normalized.temperature = req.temperature;
  if (req.top_p !== undefined) normalized.topP = req.top_p;
  if (stop?.length) normalized.stop = stop;
  if (req.reasoning_effort) normalized.reasoningEffort = req.reasoning_effort;
  return normalized;
}

/** Rough token estimate (~4 characters per token) for providers that do not report usage. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
