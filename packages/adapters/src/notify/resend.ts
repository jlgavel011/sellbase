import { isSellbaseError, sellbaseError, type NotifyAdapter } from '@sellbase/core';

/** Transactional email through Resend's REST API (fetch, no SDK). */
export function resendNotify(options: {
  apiKey: string;
  from: string;
  fetch?: typeof fetch;
}): NotifyAdapter {
  const doFetch = options.fetch ?? fetch;

  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const controller = new AbortController();
    // Cover both response headers and body consumption. A timeout has an ambiguous
    // delivery outcome, so callers must retry the same message and idempotency key.
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await doFetch(`https://api.resend.com${path}`, {
        method,
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const parsed: unknown = await res.json().catch((error: unknown) => {
        if (controller.signal.aborted) throw error;
        return {};
      });
      const json = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as T & {
        message?: string;
        name?: string;
      };
      if (!res.ok) {
        throw sellbaseError(
          res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_ERROR',
          `Resend: ${json.message ?? `HTTP ${res.status}`}`,
          res.status === 403
            ? 'Verify your sending domain in resend.com/domains, or use onboarding@resend.dev while testing.'
            : 'Check the API key and the Resend dashboard logs.',
          { status: res.status, resend_error: json.name },
        );
      }
      return json;
    } catch (error) {
      if (controller.signal.aborted) {
        throw sellbaseError(
          'INTERNAL_ERROR',
          'Resend: request timed out after 10 seconds.',
          'Check the Resend delivery log and retry with the same message and idempotency key.',
          { timeout_ms: 10_000 },
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    id: 'resend',
    channel: 'email',
    async send(message) {
      const sent = await call<{ id: string }>(
        'POST',
        '/emails',
        {
          from: message.from ?? options.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(message.reply_to ? { reply_to: message.reply_to } : {}),
          ...(message.attachments?.length
            ? {
                attachments: message.attachments.map((f) => ({
                  filename: f.filename,
                  content: f.content_base64,
                  content_type: f.content_type,
                })),
              }
            : {}),
        },
        message.idempotency_key,
      );
      if (typeof sent.id !== 'string' || sent.id.trim().length === 0) {
        throw sellbaseError(
          'INTERNAL_ERROR',
          'Resend did not return a message ID; delivery is unconfirmed.',
          'Check the Resend delivery log and retry with the same message and idempotency key.',
        );
      }
      return { provider_message_id: sent.id };
    },
    async test() {
      let domains: { data?: { name: string; status: string }[] };
      try {
        domains = await call('GET', '/domains');
      } catch (error) {
        // Sending-only keys cannot list domains. Resend distinguishes this scope
        // response from invalid keys (400 validation_error on non-sending endpoints)
        // and inactive keys (403).
        // https://resend.com/docs/api-reference/errors
        if (
          isSellbaseError(error) &&
          error.details.status === 401 &&
          error.details.resend_error === 'restricted_api_key'
        ) {
          return {
            ok: true,
            message:
              'Resend accepted a sending-only API key. Sender verification and email delivery remain unverified; send a test email to an approved address.',
          };
        }
        throw error;
      }
      const verified = (domains.data ?? [])
        .filter((d) => d.status === 'verified')
        .map((d) => d.name);
      return verified.length
        ? { ok: true, message: `Resend connected. Verified domains: ${verified.join(', ')}.` }
        : {
            ok: true,
            message:
              'Resend connected, but no verified domain yet: emails can only go to your own address. Verify a domain in resend.com/domains.',
          };
    },
  };
}
