import { runJobs } from '../jobs.js';
import { deps } from './adapters.js';

declare const Deno: {
  serve(handler: (req: Request) => Response | Promise<Response>): void;
  env: { get(name: string): string | undefined };
  version?: { deno?: string };
};

const d = deps({ applicationName: 'sellbase-jobs' });
const bootId = crypto.randomUUID();

/** Connection metadata only: never return the URL, credentials, or host name. */
function databaseEndpoint() {
  try {
    const url = new URL(Deno.env.get('SUPABASE_DB_URL') ?? '');
    const port = Number(url.port || '5432');
    const kind = Deno.env.get('SELLBASE_DB_HOST')
      ? 'local_override'
      : url.hostname.endsWith('.pooler.supabase.com')
        ? port === 6543
          ? 'shared_transaction_pooler'
          : 'shared_session_pooler'
        : /^db\.[a-z0-9]+\.supabase\.co$/.test(url.hostname)
          ? 'direct'
          : 'unknown';
    return { kind, port };
  } catch {
    return { kind: 'unknown', port: null };
  }
}

/** Invoked by pg_cron (via pg_net) with the service role key. */
Deno.serve(async (req) => {
  const auth = req.headers.get('authorization') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey || auth !== `Bearer ${serviceKey}`) {
    return Response.json(
      {
        error: {
          code: 'UNAUTHORIZED',
          message: 'Service role key required.',
          hint: 'Only the scheduler calls this function.',
          details: {},
        },
      },
      { status: 401 },
    );
  }
  const requestId = crypto.randomUUID();
  const started = performance.now();
  let currentPhase = 'request';
  let phaseStarted = started;
  const log = (state: string, errorCode?: string) => {
    try {
      console.info(
        JSON.stringify({
          event: 'sellbase.jobs',
          runtime: Deno.version?.deno ?? null,
          boot_id: bootId,
          request_id: requestId,
          execution_id: Deno.env.get('SB_EXECUTION_ID') ?? null,
          phase: currentPhase,
          state,
          phase_ms: Math.round(performance.now() - phaseStarted),
          elapsed_ms: Math.round(performance.now() - started),
          db_endpoint: databaseEndpoint(),
          ...(errorCode ? { error_code: errorCode } : {}),
        }),
      );
    } catch {
      /* Logging must not interrupt work. */
    }
  };
  log('start');
  try {
    const result = await runJobs(d, {
      onPhase: (next) => {
        if (currentPhase !== 'request') log('complete');
        currentPhase = next;
        phaseStarted = performance.now();
        log('start');
      },
    });
    if (currentPhase !== 'request') log('complete');
    currentPhase = 'request';
    phaseStarted = started;
    log('complete');
    return Response.json(result);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    const safeCode = typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
    log('failed', safeCode);
    return Response.json(
      {
        error: {
          code: 'JOBS_FAILED',
          message: 'Scheduled work could not finish.',
          hint: 'Inspect the request phase logs; unfinished durable work will be retried.',
          details: { request_id: requestId },
        },
      },
      { status: 503 },
    );
  }
});
