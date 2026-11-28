import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from '../src/pages/settings.js';
import { texts } from '../src/texts.js';
import type * as AdminUi from '../src/ui.js';

const state = vi.hoisted(() => ({
  sender: undefined as string | null | undefined,
  locale: 'en' as 'en' | 'es',
}));

vi.mock('../src/context.js', async () => {
  const { texts: localized } = await import('../src/texts.js');
  return {
    useAdmin: () => ({
      t: localized[state.locale],
      session: null,
      sellbase: { admin: { integrations: {} } },
    }),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: {
      data: [],
      ...(state.sender === undefined ? {} : { notification_sender: state.sender }),
    },
  }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('../src/shell.js', () => ({
  Page: ({ children }: { children: ReactNode }) => createElement('main', null, children),
  useSlot: () => null,
  useSaveBar: () => undefined,
  // This deliberately disagrees with the server sender, reproducing the original bug.
  useStore: () => ({ data: { name: 'Store Contact', contact_email: 'support@example.test' } }),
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

beforeEach(() => {
  state.sender = undefined;
  state.locale = 'en';
});

describe('Notifications sender display', () => {
  it.each(['en', 'es'] as const)(
    'uses the server sender instead of store contact fields (%s)',
    (locale) => {
      state.locale = locale;
      state.sender = 'Configured Store <delivery@example.test>';
      const html = renderToStaticMarkup(createElement(SettingsPage, { section: 'notifications' }));
      expect(html).toContain('Configured Store &lt;delivery@example.test&gt;');
      expect(html).not.toContain('support@example.test');
      expect(html).not.toContain('orders@example.com');
    },
  );

  it.each([
    { locale: 'en', sender: undefined },
    { locale: 'en', sender: null },
    { locale: 'es', sender: undefined },
    { locale: 'es', sender: null },
  ] as const)(
    'reports unknown for an older server or custom runtime ($locale, $sender)',
    ({ locale, sender }) => {
      state.locale = locale;
      state.sender = sender;
      const html = renderToStaticMarkup(createElement(SettingsPage, { section: 'notifications' }));
      expect(html).toContain(texts[locale].notificationSettings.senderUnknown);
      expect(html).not.toContain('support@example.test');
      expect(html).not.toContain('orders@example.com');
    },
  );
});
