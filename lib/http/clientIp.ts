/** The caller's address, or "unknown". On Vercel the platform sets
 * x-forwarded-for itself, so a client can't forge the first entry. */
export function clientIp(h: Headers): string {
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip")?.trim() || "unknown";
}
