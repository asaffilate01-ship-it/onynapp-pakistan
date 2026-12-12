export function signatureMessage(timestamp: string, body: string): string {
  return `${timestamp}.${body}`;
}

export function retryDelaySeconds(attempt: number): number {
  const normalizedAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(3600, 30 * 2 ** (normalizedAttempt - 1));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function providerOrderId(value: unknown): string | null {
  const body = asRecord(value);
  if (!body) return null;
  const result = asRecord(body.result);
  const candidates = [
    body.providerOrderId,
    body.provider_order_id,
    body.orderId,
    body.order_id,
    result?.providerOrderId,
    result?.provider_order_id,
    result?.orderId,
    result?.order_id,
  ].filter((candidate) => candidate !== undefined && candidate !== null);
  if (!candidates.length || candidates.some((id) => typeof id !== "string" || !id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id))) {
    return null;
  }
  const ids = [...new Set(candidates.map((id) => String(id).trim()))];
  return ids.length === 1 ? ids[0] : null;
}

export function isPositiveAcknowledgement(status: number, value: unknown): boolean {
  const body = asRecord(value);
  const result = asRecord(body?.result);
  if (!body || !providerOrderId(value) || body.ok === false || result?.ok === false || body.error || result?.error) return false;
  if (status >= 200 && status < 300) return true;
  if (status !== 409) return false;
  return Boolean(
    body.existing === true ||
    body.duplicate === true ||
    result?.existing === true ||
    result?.duplicate === true,
  );
}

// Persist only bounded structured acknowledgement facts; never arbitrary provider
// response text, nested objects, error messages, headers or customer data.
export function responseExcerpt(value: unknown): Record<string, unknown> {
  const body = asRecord(value);
  if (!body) return {};
  const excerpt: Record<string, unknown> = {};
  for (const key of ["ok", "existing", "duplicate"]) {
    if (typeof body[key] === "boolean") excerpt[key] = body[key];
  }
  const id = providerOrderId(body);
  if (id) excerpt[typeof body.orderId === "string" ? "orderId" : "providerOrderId"] = id;
  return excerpt;
}

export function validHandoffUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.port || url.pathname !== "/api/connectors/marketplace"
    ) return null;
    return url;
  } catch {
    return null;
  }
}
