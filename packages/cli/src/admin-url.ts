import { cliError } from './util.js';

/** Hosted invitations need an explicit destination; local owners sign in with a password. */
export function resolveAdminUrl(options: {
  adminUrl?: string;
  ownerEmail?: string;
  local: boolean;
}): string | undefined {
  if (options.adminUrl === undefined) {
    if (!options.local && options.ownerEmail) {
      throw cliError(
        '--admin-url is required when inviting an owner to a hosted project.',
        'Pass --admin-url https://example.com/admin (or /admin/ for the static admin), and add that exact URL to Supabase Auth → URL Configuration → Redirect URLs before sending the invitation.',
      );
    }
    return undefined;
  }

  const hint =
    'Use the absolute admin URL, e.g. https://example.com/admin. HTTPS is required except for localhost, 127.0.0.1 or [::1] during development. Do not include credentials, a query, a fragment or wildcards.';
  let url: URL;
  try {
    url = new URL(options.adminUrl);
  } catch {
    throw cliError('Invalid --admin-url.', hint);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    options.adminUrl !== options.adminUrl.trim() ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[*{}]/.test(options.adminUrl)
  ) {
    throw cliError('Invalid --admin-url.', hint);
  }
  return url.href;
}
