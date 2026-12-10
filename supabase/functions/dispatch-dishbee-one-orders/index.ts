// @ts-nocheck
import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  isPositiveAcknowledgement,
  providerOrderId,
  responseExcerpt,
  signatureMessage,
  validHandoffUrl,
} from "../_shared/dishbee-handoff.ts";

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function hmac(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return json(405, { error: "Method not allowed" });
  const cronSecret = Deno.env.get("CRON_SECRET");
  if (!cronSecret || request.headers.get("x-cron-secret") !== cronSecret) {
    return json(401, { error: "Unauthorised" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const handoffUrl = validHandoffUrl(Deno.env.get("DISHBEE_ONE_HANDOFF_URL"));
  const connectorToken = Deno.env.get("DISHBEE_ONE_CONNECTOR_TOKEN");
  const signingSecret = Deno.env.get("DISHBEE_ONE_HANDOFF_SECRET");
  if (!supabaseUrl || !serviceKey || !handoffUrl || !connectorToken || !signingSecret || connectorToken.trim().length < 32 || signingSecret.trim().length < 32 || connectorToken.trim() === signingSecret.trim()) {
    return json(503, { error: "Dishbee One handoff worker is not configured" });
  }

  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data: jobs, error } = await supabase.rpc("service_claim_dishbee_one_handoffs", {
    p_limit: 5,
  });
  if (error) return json(503, { error: "Handoff outbox claim failed" });

  let acknowledged = 0;
  let failed = 0;
  let completionUnconfirmed = 0;
  for (const job of jobs ?? []) {
    let accepted = false;
    let httpStatus: number | null = null;
    let providerId: string | null = null;
    let excerpt: Record<string, unknown> = {};
    let failureCode = "handoff_request_failed";
    try {
      const body = JSON.stringify(job.payload);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const digest = await sha256(body);
      const signature = await hmac(signingSecret, signatureMessage(timestamp, body));
      const response = await fetch(handoffUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
        headers: {
          authorization: `Bearer ${connectorToken}`,
          "content-type": "application/json",
          "idempotency-key": job.idempotency_key,
          "x-dishbee-plus-product": "dishbee-plus-pakistan",
          "x-dishbee-plus-schema": "1",
          "x-dishbee-plus-timestamp": timestamp,
          "x-dishbee-plus-payload-sha256": digest,
          "x-dishbee-plus-signature": `v1=${signature}`,
        },
        body,
      });
      httpStatus = response.status;
      const reader = response.body?.getReader();
      if (!reader) throw new Error("missing_response");
      let length = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 32_768) throw new Error("oversized_response");
          chunks.push(value);
        }
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      accepted = isPositiveAcknowledgement(httpStatus, parsed);
      providerId = accepted ? providerOrderId(parsed) : null;
      excerpt = accepted ? responseExcerpt(parsed) : {};
      failureCode = `handoff_http_${httpStatus}_unacknowledged`;
    } catch {
      // Never persist raw provider errors, URLs, response text or credentials.
      accepted = false;
      providerId = null;
      excerpt = {};
    }

    // The completion RPC returns void. A thrown exception or RPC error is an
    // uncertain local outcome, not proof of success. Never complete twice.
    try {
      const { error: completionError } = await supabase.rpc("service_complete_dishbee_one_handoff", {
        p_id: job.id,
        p_acknowledged: accepted,
        p_http_status: httpStatus,
        p_provider_order_id: providerId,
        p_response: excerpt,
        p_error: accepted ? null : failureCode,
      });
      if (completionError) { completionUnconfirmed += 1; continue; }
      if (accepted) acknowledged += 1;
      else failed += 1;
    } catch {
      completionUnconfirmed += 1;
    }
  }

  return json(completionUnconfirmed ? 503 : 200, { claimed: jobs?.length ?? 0, acknowledged, failed, completionUnconfirmed });
});
