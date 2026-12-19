import type { FastifyReply } from "fastify";

/** OpenAI-style error envelope, so existing client SDKs surface gateway errors naturally. */
export function sendError(
  reply: FastifyReply,
  status: number,
  type: string,
  message: string,
  code: string | null = null,
  extraHeaders: Record<string, string> = {},
): FastifyReply {
  for (const [k, v] of Object.entries(extraHeaders)) reply.header(k, v);
  return reply.code(status).send({ error: { message, type, code, param: null } });
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}
