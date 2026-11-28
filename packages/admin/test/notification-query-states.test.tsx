// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import type { Sellbase } from '@sellbase/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from '../src/pages/settings.js';
import { texts } from '../src/texts.js';
import type * as AdminUi from '../src/ui.js';

type IntegrationList = Awaited<ReturnType<Sellbase['admin']['integrations']['list']>>;
const state = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'es',
  list: vi.fn<() => Promise<IntegrationList>>(),
  connect: vi.fn(),
  send: vi.fn(),
}));

vi.mock('../src/context.js', async () => {
  const { texts: localized } = await import('../src/texts.js');
  return {
    useAdmin: () => ({
      t: localized[state.locale],
      session: { user: { email: 'operator@example.test' } },
      sellbase: {
        admin: {
          integrations: { list: state.list, connect: state.connect, testEmail: state.send },
        },
      },
    }),
  };
});

vi.mock('../src/shell.js', () => ({
  Page: ({ children }: { children: ReactNode }) => createElement('main', null, children),
  useSlot: () => null,
  useSaveBar: () => undefined,
  useStore: () => ({ data: { name: 'Store', contact_email: 'accounts@example.test' } }),
}));

vi.mock('../src/router.js', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) =>
    createElement('a', { href: to }, children),
  useRouter: () => ({}),
}));

vi.mock('../src/ui.js', async (importOriginal) => ({
  ...(await importOriginal<typeof AdminUi>()),
  useToast: () => vi.fn(),
}));

const queryKey = ['sellbase-admin', 'integrations'];
const clients: QueryClient[] = [];

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <SettingsPage section="notifications" />
    </QueryClientProvider>,
  );
  return client;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function connectedResponse(): IntegrationList {
  return {
    data: [
      {
        provider: 'resend',
        kind: 'notify',
        status: 'connected',
        config: {},
        connected_at: '2026-01-01T00:00:00.000Z',
        last_error: null,
      },
    ],
  };
}

function testButton() {
  return screen.getByRole<HTMLButtonElement>('button', {
    name: texts[state.locale].notificationSettings.test,
  });
}

beforeEach(() => {
  state.locale = 'en';
  state.list.mockReset();
  state.connect.mockReset();
  state.send.mockReset().mockResolvedValue({ ok: true, provider: 'resend' });
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
});

describe('Notifications connection query lifecycle', () => {
  it.each(['en', 'es'] as const)(
    'waits for the connection result before enabling sends (%s)',
    async (locale) => {
      state.locale = locale;
      const n = texts[locale].notificationSettings;
      const pending = deferred<IntegrationList>();
      state.list.mockReturnValueOnce(pending.promise);
      mount();

      expect(screen.getByRole('status').textContent).toBe(n.checkingConnection);
      expect(screen.queryByText(n.notConnected)).toBeNull();
      expect(screen.queryByLabelText(n.apiKey, { exact: false })).toBeNull();
      expect(testButton().disabled).toBe(true);
      fireEvent.submit(testButton().closest('form')!);
      expect(state.send).not.toHaveBeenCalled();

      await act(async () => pending.resolve(connectedResponse()));
      await screen.findByText(n.connected);
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByText(n.notConnected)).toBeNull();
      expect(testButton().disabled).toBe(false);
      fireEvent.submit(testButton().closest('form')!);
      await waitFor(() =>
        expect(state.send).toHaveBeenCalledExactlyOnceWith('operator@example.test'),
      );
    },
  );

  it.each(['en', 'es'] as const)(
    'reports a failed read and retries without claiming disconnection (%s)',
    async (locale) => {
      state.locale = locale;
      const t = texts[locale];
      const n = t.notificationSettings;
      const retry = deferred<IntegrationList>();
      state.list.mockRejectedValueOnce(new Error('Private diagnostic detail'));
      state.list.mockReturnValueOnce(retry.promise);
      mount();

      await screen.findByText(n.loadError);
      expect(screen.getByText(n.statusUnknown)).toBeTruthy();
      expect(screen.queryByText(n.notConnected)).toBeNull();
      expect(screen.queryByText('Private diagnostic detail')).toBeNull();
      expect(screen.queryByLabelText(n.apiKey, { exact: false })).toBeNull();
      expect(testButton().disabled).toBe(true);
      fireEvent.submit(testButton().closest('form')!);
      expect(state.send).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: t.common.retry }));
      await waitFor(() => expect(state.list).toHaveBeenCalledTimes(2));
      expect(testButton().disabled).toBe(true);
      expect(screen.queryByText(n.notConnected)).toBeNull();
      await act(async () => retry.resolve(connectedResponse()));
      await screen.findByText(n.connected);
      expect(screen.queryByText(n.loadError)).toBeNull();
      expect(testButton().disabled).toBe(false);
    },
  );

  it.each(['en', 'es'] as const)(
    'shows the disconnected setup only after a successful empty result (%s)',
    async (locale) => {
      state.locale = locale;
      const n = texts[locale].notificationSettings;
      state.list.mockResolvedValue({ data: [] });
      state.send.mockResolvedValue({ ok: true, provider: 'log' });
      mount();

      await screen.findByText(n.notConnected);
      expect(screen.getByText(n.notConnectedHint)).toBeTruthy();
      expect(screen.getByLabelText(n.apiKey, { exact: false })).toBeTruthy();
      expect(screen.queryByText(n.statusUnknown)).toBeNull();
      expect(testButton().disabled).toBe(false);
      fireEvent.submit(testButton().closest('form')!);
      await waitFor(() =>
        expect(state.send).toHaveBeenCalledExactlyOnceWith('operator@example.test'),
      );
    },
  );

  it('keeps a known connection usable during background refresh', async () => {
    const n = texts.en.notificationSettings;
    const refresh = deferred<IntegrationList>();
    state.list.mockResolvedValueOnce(connectedResponse());
    state.list.mockReturnValueOnce(refresh.promise);
    const client = mount();
    await screen.findByText(n.connected);

    act(() => {
      void client.invalidateQueries({ queryKey });
    });
    await waitFor(() => expect(state.list).toHaveBeenCalledTimes(2));
    expect(screen.getByText(n.connected)).toBeTruthy();
    expect(screen.queryByText(n.notConnected)).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(n.checkingConnection);
    expect(testButton().disabled).toBe(false);

    await act(async () => refresh.resolve({ data: [] }));
    await screen.findByText(n.notConnected);
    expect(screen.queryByText(n.connected)).toBeNull();
  });

  it('labels failed refresh data as last known and guards both mutation forms until retry succeeds', async () => {
    const t = texts.en;
    const n = t.notificationSettings;
    state.list.mockResolvedValueOnce(connectedResponse());
    state.list.mockRejectedValueOnce(new Error('Refresh failed'));
    state.list.mockResolvedValueOnce(connectedResponse());
    const client = mount();
    await screen.findByText(n.connected);
    fireEvent.click(screen.getByRole('button', { name: n.reconnect }));
    fireEvent.change(screen.getByLabelText(n.apiKey, { exact: false }), {
      target: { value: 're_synthetic_fixture' },
    });

    act(() => {
      void client.invalidateQueries({ queryKey });
    });
    await screen.findByText(n.refreshError);
    expect(screen.getByText(n.connected)).toBeTruthy();
    expect(screen.queryByText(n.notConnected)).toBeNull();
    const connectButton = screen.getByRole<HTMLButtonElement>('button', { name: n.connect });
    expect(connectButton.disabled).toBe(true);
    expect(testButton().disabled).toBe(true);
    fireEvent.submit(connectButton.closest('form')!);
    fireEvent.submit(testButton().closest('form')!);
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: t.common.retry }));
    await waitFor(() => expect(screen.queryByText(n.refreshError)).toBeNull());
    expect(screen.getByText(n.connected)).toBeTruthy();
    expect(connectButton.disabled).toBe(false);
    expect(testButton().disabled).toBe(false);
    expect(state.list).toHaveBeenCalledTimes(3);
  });
});
