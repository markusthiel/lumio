import type { FastifyReply } from "fastify";

/** 429 answer while an account has to wait before the next second-factor
 *  code (services/second-factor-limit.ts). The studio shows
 *  apiError.secondFactorThrottled for this code. */
export function replySecondFactorThrottled(reply: FastifyReply, seconds: number) {
  return reply
    .status(429)
    .header("retry-after", String(seconds))
    .send({
      error: "second_factor_throttled",
      message: "Too many incorrect codes. Please wait before you try again.",
      retryAfterSeconds: seconds,
    });
}
