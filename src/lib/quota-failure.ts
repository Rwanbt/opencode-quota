export function quotaFailure(message: string) {
  if (/\b(401|403)\b|expired|sign-in|login required|unauthori[sz]ed/i.test(message)) return "auth";
  if (
    /\b(408|429|5\d\d)\b|timed? ?out|network|fetch failed|ECONNRESET|rate limit|cooldown/i.test(
      message,
    )
  )
    return "temporary";
  return "unavailable";
}
