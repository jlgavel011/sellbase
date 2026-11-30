import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resendNotify } from '@sellbase/adapters';
import { edgeDeps } from '../src/edge/env.js';

const mocks = vi.hoisted(() => ({ sql: vi.fn() }));
vi.mock('../src/db.js', () => ({ createSql: () => mocks.sql }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));

beforeEach(() => {
  mocks.sql.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('edge notification sender resolution', () => {
  it.each([
    {
      override: 'Configured Store <delivery@example.test>',
      contact: 'support@example.test',
      expected: 'Configured Store <delivery@example.test>',
    },
    {
      override: undefined,
      contact: 'support@example.test',
      expected: 'Sample Store <support@example.test>',
    },
    {
      override: undefined,
      contact: null,
      expected: 'Sample Store <orders@example.com>',
    },
  ])(
    'reports the same From header sent to the provider ($expected)',
    async ({ override, contact, expected }) => {
      const environment: Record<string, string | undefined> = {
        SUPABASE_URL: 'https://project.example.test',
        SUPABASE_SERVICE_ROLE_KEY: 'unused-test-service-key',
        SUPABASE_DB_URL: 'unused-test-database-url',
        SELLBASE_EMAIL_FROM: override,
        UNRELATED_PRIVATE_VALUE: 'must-not-be-reported',
      };
      vi.stubGlobal('Deno', { env: { get: (name: string) => environment[name] } });
      mocks.sql.mockImplementation(async (parts: TemplateStringsArray) => {
        const query = parts.join('?');
        if (query.includes('from sellbase.stores')) {
          return [{ name: 'Sample Store', contact_email: contact }];
        }
        if (query.includes('sellbase.get_integration_secret')) {
          return [{ secret: JSON.stringify({ secret_key: 'unused-provider-fixture' }) }];
        }
        throw new Error('Unexpected database operation');
      });
      const providerFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ id: 'message-fixture' }),
      );
      const notificationFactory = vi.fn((secrets: Record<string, string> | null, from: string) =>
        resendNotify({ apiKey: secrets?.secret_key ?? '', from, fetch: providerFetch }),
      );
      const deps = edgeDeps({
        payments: () => {
          throw new Error('Unexpected payment adapter');
        },
        shipping: () => {
          throw new Error('Unexpected shipping adapter');
        },
        notify: notificationFactory,
      });

      const reported = await deps.notificationSender?.('store-id');
      expect(reported).toBe(expected);
      expect(notificationFactory).not.toHaveBeenCalled();
      expect(providerFetch).not.toHaveBeenCalled();
      expect(
        mocks.sql.mock.calls.every(
          ([parts]) => !parts.join('?').includes('get_integration_secret'),
        ),
      ).toBe(true);

      const notify = await deps.notify('store-id');
      await notify.send({
        to: 'recipient@example.test',
        subject: 'Fixture',
        html: '<p>Fixture</p>',
        text: 'Fixture',
        idempotency_key: 'sender-fixture',
      });
      const request = providerFetch.mock.calls[0]?.[1];
      expect(JSON.parse(String(request?.body)).from).toBe(reported);
      expect(reported).not.toContain(environment.UNRELATED_PRIVATE_VALUE);
    },
  );
});
