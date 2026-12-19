/**
 * Any OpenAI-compatible Chat Completions endpoint (OpenAI, vLLM, Ollama, Groq, Together, LM Studio ...)
 * over plain fetch, including server-sent-event streaming.
 */
import {
  type CompletionResult,
  estimateTokens,
  type FinishReason,
  type NormalizedRequest,
  type StreamEvent,
} from "../types.js";
import {
  type CallOptions,
  kindFromStatus,
  type Provider,
  ProviderError,
  parseRetryAfter,
} from "./base.js";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: FetchLike;
}

interface ChatCompletionJson {
  model?: string;
  choices?: { message?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

interface ChunkJson {
  model?: string;
  choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

function mapFinish(reason: string | null | undefined): FinishReason {
  if (reason === "length") return "length";
  if (reason === "content_filter") return "content_filter";
  if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
  return "stop";
}

export class OpenAIProvider implements Provider {
  readonly type = "openai" as const;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;

  constructor(
    readonly name: string,
    private readonly options: OpenAIProviderOptions,
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  buildBody(model: string, req: NormalizedRequest, stream: boolean): Record<string, unknown> {
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      ...req.messages,
    ];
    const body: Record<string, unknown> = { model, messages };
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.stop?.length) body.stop = req.stop;
    if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  private async post(body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw new ProviderError("request aborted (timeout)", "timeout");
      throw new ProviderError(`network error: ${(err as Error).message}`, "network");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError(
        `${this.name} HTTP ${response.status}`,
        kindFromStatus(response.status),
        response.status,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }
    return response;
  }

  async complete(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): Promise<CompletionResult> {
    const response = await this.post(this.buildBody(model, req, false), opts.signal);
    const data = (await response.json()) as ChatCompletionJson;
    const choice = data.choices?.[0];
    const text = choice?.message?.content ?? "";
    const usage =
      data.usage?.prompt_tokens !== undefined && data.usage.completion_tokens !== undefined
        ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens }
        : {
            inputTokens: estimateTokens(JSON.stringify(req.messages)),
            outputTokens: estimateTokens(text),
            estimated: true,
          };
    return {
      text,
      finishReason: mapFinish(choice?.finish_reason),
      usage,
      model: data.model ?? model,
    };
  }

  async *stream(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): AsyncIterable<StreamEvent> {
    const response = await this.post(this.buildBody(model, req, true), opts.signal);
    if (!response.body) throw new ProviderError("empty streaming response", "server");
    let text = "";
    let finish: string | null | undefined;
    let usage: ChunkJson["usage"] = null;
    let served = model;
    try {
      for await (const data of sseData(response.body)) {
        if (data === "[DONE]") break;
        const chunk = JSON.parse(data) as ChunkJson;
        if (chunk.model) served = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) {
          text += delta;
          yield { type: "delta", text: delta };
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (opts.signal.aborted) throw new ProviderError("stream aborted (timeout)", "timeout");
      throw new ProviderError(`stream error: ${(err as Error).message}`, "network");
    }
    yield {
      type: "done",
      finishReason: mapFinish(finish),
      usage:
        usage?.prompt_tokens !== undefined && usage.completion_tokens !== undefined
          ? { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens }
          : {
              inputTokens: estimateTokens(JSON.stringify(req.messages)),
              outputTokens: estimateTokens(text),
              estimated: true,
            },
      model: served,
    };
  }
}

/** Yield the `data:` payloads of a server-sent-event stream. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n");
    while (boundary !== -1) {
      const line = buffer.slice(0, boundary).replace(/\r$/, "");
      buffer = buffer.slice(boundary + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
      boundary = buffer.indexOf("\n");
    }
  }
  const rest = buffer.trim();
  if (rest.startsWith("data:")) yield rest.slice(5).trim();
}
