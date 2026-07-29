/**
 * Turn a raw HTTP/error response body into a short, human-readable summary.
 *
 * Backends (or proxies/tunnels like ngrok) sometimes return a multi-KB HTML
 * error page or a large JSON blob on failure. Dumping that verbatim into the
 * chat UI or an error toast is unreadable noise — extract a concise message
 * (or a friendly fallback) instead, and hard-cap the length either way.
 */
export function summarizeErrorBody(body: string): string {
  const trimmed = (body || "").trim();
  if (!trimmed) return "(응답 본문 없음)";

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("<!doctype") || lower.startsWith("<html") || trimmed.startsWith("<")) {
    return "서버가 HTML 오류 페이지를 반환했습니다. 주소나 터널(ngrok 등) 연결을 확인하세요.";
  }

  try {
    const json = JSON.parse(trimmed);
    const candidates = [
      json?.detail?.message,
      json?.error?.message,
      json?.message,
      typeof json?.error === "string" ? json.error : undefined,
      typeof json?.detail === "string" ? json.detail : undefined,
    ];
    const found = candidates.find((c) => typeof c === "string" && c.trim());
    if (found) return truncateForDisplay(found.trim());
  } catch {
    /* not JSON — fall through to plain-text truncation */
  }

  return truncateForDisplay(trimmed);
}

function truncateForDisplay(s: string, max = 220): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "…";
}
