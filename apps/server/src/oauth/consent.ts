// The pages of the authorization flow, rendered on the server: plain HTML, the instance brand, English or Italian, no
// script. The consent page is not a page of the web app on purpose: the proxy of a production instance serves the
// web app's static files, so the server could not put `frame-ancestors 'none'` on it, and a page that decides what a
// stranger's app may do must never be framable.
//
// Everything a person or a client typed (the client's name, a workspace name, an email, a host) goes through
// `escapeHtml`; the only markup that is not escaped is this file's own.
import type { Brand } from '@torch/shared/brand';
import type { MemberRole } from '@torch/shared/db/schema';
import { type Locale, t } from '@torch/shared/i18n';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { escapeHtml } from '../mail/escape.ts';
import type { AuthRequest } from './authorize-request.ts';

export type ErrorPage =
  | 'invalid_client'
  | 'invalid_redirect'
  | 'expired'
  | 'too_large'
  | 'rate_limited'
  | 'bad_request';

const ERROR_TEXT: Record<ErrorPage, string> = {
  invalid_client: 'oauth.error.invalidClient',
  invalid_redirect: 'oauth.error.invalidRedirect',
  expired: 'oauth.error.expired',
  too_large: 'oauth.error.tooLarge',
  rate_limited: 'oauth.error.rateLimited',
  bad_request: 'oauth.error.badRequest',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** The host of an address, or null. */
function hostOf(address: string): string | null {
  try {
    return new URL(address).host;
  } catch {
    return null;
  }
}

/** True when the address is an app on this computer (a loopback address). */
export function isLoopbackAddress(address: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(address).hostname);
  } catch {
    return false;
  }
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f6f7;--card:#fff;--fg:#111;--muted:#555;--line:#d9d9de}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1d1d20;--fg:#f2f2f3;--muted:#a0a0a8;--line:#35353b}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
header{display:flex;align-items:center;gap:10px;margin-bottom:16px;font-weight:600}
header img{height:28px;width:auto;max-width:120px}
h1{font-size:1.2rem;line-height:1.3;margin:0 0 12px}
p{margin:0 0 12px}
.muted{color:var(--muted);font-size:.9rem}
.signed{margin:16px 0 0}
ul{margin:0 0 12px;padding-left:1.2rem}
li{margin-bottom:4px}
label{display:block;font-weight:600;margin-bottom:4px}
select{width:100%;padding:8px;margin-bottom:12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}
.actions{display:flex;gap:10px;margin-top:16px}
button,.button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);font:inherit;font-weight:600;cursor:pointer;text-align:center;text-decoration:none}
button.primary,.button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
`;

/** `#rgb` or `#rrggbb` as the brand check allows, else black; the page puts it in CSS, so nothing else may through. */
function accentOf(brand: Brand): string {
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(brand.accentColor)
    ? brand.accentColor
    : '#000000';
}

/** White on a dark accent, black on a pale one (the same rule as the web app's `readableForeground`). */
function foregroundFor(accent: string): string {
  const hex =
    accent.length === 4
      ? accent
          .slice(1)
          .split('')
          .map((c) => c + c)
          .join('')
      : accent.slice(1);
  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#000000' : '#ffffff';
}

/** A path of this site only: nothing that is a scheme, a host or a protocol-relative address. */
const isSitePath = (value: string) => /^\/(?!\/)[^\s"'<>\\]*$/.test(value);

function logoMarkup(brand: Brand): string {
  const light = isSitePath(brand.logoLight) ? brand.logoLight : null;
  const dark = isSitePath(brand.logoDark) ? brand.logoDark : null;
  if (!light) return '';
  const source = dark
    ? `<source media="(prefers-color-scheme: dark)" srcset="${escapeHtml(dark)}">`
    : '';
  return `<picture>${source}<img src="${escapeHtml(light)}" alt=""></picture>`;
}

function page(brand: Brand, locale: Locale, body: string): string {
  const accent = accentOf(brand);
  return [
    '<!doctype html>',
    `<html lang="${locale}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${escapeHtml(t(locale, 'oauth.title', { brand: brand.productName }))}</title>`,
    `<style>${STYLE}:root{--accent:${accent};--accent-fg:${foregroundFor(accent)}}</style>`,
    '</head>',
    '<body>',
    `<main><header>${logoMarkup(brand)}<span>${escapeHtml(brand.productName)}</span></header>`,
    body,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}

/** A page that says why the request cannot continue. It never carries anything the request supplied. */
export function renderErrorPage(input: { brand: Brand; locale: Locale; kind: ErrorPage }): string {
  const { brand, locale, kind } = input;
  return page(
    brand,
    locale,
    `<h1>${escapeHtml(t(locale, 'oauth.error.heading'))}</h1><p>${escapeHtml(t(locale, ERROR_TEXT[kind]))}</p>`,
  );
}

/**
 * An error found before the person has acted, for a client whose address is not local: shown, not followed. Self
 * registration is open to anybody, so redirecting at once would make every instance an open redirector (RFC 9700
 * 4.11.2). The person sees which host the app wants to send them to and chooses to go there.
 */
export function renderBackPage(input: {
  brand: Brand;
  locale: Locale;
  host: string;
  /** The redirect address with `error`, `state` and `iss` in its query. */
  href: string;
}): string {
  const { brand, locale } = input;
  return page(
    brand,
    locale,
    [
      `<h1>${escapeHtml(t(locale, 'oauth.error.heading'))}</h1>`,
      `<p>${escapeHtml(t(locale, 'oauth.error.invalidRequest'))}</p>`,
      `<p><a class="button" href="${escapeHtml(input.href)}" rel="noopener noreferrer">${escapeHtml(t(locale, 'oauth.error.back', { host: input.host }))}</a></p>`,
    ].join('\n'),
  );
}

/** The page of a person who is not signed in: who asks, and a link that signs in and comes back. */
export function renderSignInPage(input: {
  brand: Brand;
  locale: Locale;
  clientName: string;
  loginPath: string;
}): string {
  const { brand, locale } = input;
  const vars = { client: input.clientName, brand: brand.productName };
  return page(
    brand,
    locale,
    [
      `<h1>${escapeHtml(t(locale, 'oauth.signin.heading'))}</h1>`,
      `<p>${escapeHtml(t(locale, 'oauth.signin.intro', vars))}</p>`,
      `<p><a class="button primary" href="${escapeHtml(input.loginPath)}">${escapeHtml(t(locale, 'oauth.signin.button'))}</a></p>`,
    ].join('\n'),
  );
}

export type ConsentWorkspace = { id: string; name: string; role: MemberRole };

export type ConsentInput = {
  brand: Brand;
  locale: Locale;
  request: AuthRequest;
  /** Where the form posts to: the continuation address of the request. */
  action: string;
  workspaces: ConsentWorkspace[];
  email: string;
  csrf: string;
  /** For each workspace, the requested scopes its role may not hold (from the role caps; empty today). */
  cappedScopes?: (workspace: ConsentWorkspace) => McpScope[];
};

/**
 * The consent page: who asks (the client's name, and "unverified" next to a name nobody checked), where the person is
 * sent afterwards (the redirect host; "an app on this computer" for a loopback address), which workspace, what it may
 * do, and the two buttons. A client identified by an address of its own also shows that host: it is the one fact about
 * the client that its name cannot fake.
 */
export function renderConsentPage(input: ConsentInput): string {
  const { brand, locale, request, workspaces } = input;
  const unverified =
    request.clientKind === 'dcr' ? ` (${t(locale, 'oauth.consent.unverified')})` : '';
  const clientLabel = `${request.clientName}${unverified}`;
  const vars = { client: clientLabel, brand: brand.productName };

  const parts: string[] = [`<h1>${escapeHtml(t(locale, 'oauth.consent.heading', vars))}</h1>`];

  if (request.clientKind === 'cimd') {
    const host = hostOf(request.clientId);
    if (host) {
      parts.push(
        `<p class="muted">${escapeHtml(t(locale, 'oauth.consent.identifiedBy', { host }))}</p>`,
      );
    }
  }

  const redirectHost = hostOf(request.redirectUri) ?? '';
  parts.push(
    `<p class="muted">${escapeHtml(
      isLoopbackAddress(request.redirectUri)
        ? t(locale, 'oauth.consent.redirectLocal')
        : t(locale, 'oauth.consent.redirect', { host: redirectHost }),
    )}</p>`,
  );

  parts.push(`<p>${escapeHtml(t(locale, 'oauth.consent.asks'))}</p>`);
  parts.push(
    `<ul>${request.scopes
      .map((scope) => `<li>${escapeHtml(t(locale, `oauth.scope.${scope}`))}</li>`)
      .join('')}</ul>`,
  );

  const notes: string[] = [];
  for (const workspace of workspaces) {
    const capped = input.cappedScopes?.(workspace) ?? [];
    if (capped.length === 0) continue;
    notes.push(
      `<p class="muted">${escapeHtml(
        t(locale, 'oauth.consent.capped', {
          workspace: workspace.name,
          role: t(locale, `role.${workspace.role}`),
          scopes: capped.map((scope) => t(locale, `oauth.scope.${scope}`)).join(', '),
        }),
      )}</p>`,
    );
  }
  parts.push(...notes);
  parts.push(`<p class="muted">${escapeHtml(t(locale, 'oauth.consent.actsAsYou'))}</p>`);

  const only = workspaces.length === 1 ? workspaces[0] : undefined;
  const form: string[] = [
    `<form method="post" action="${escapeHtml(input.action)}">`,
    `<input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">`,
  ];
  if (only) {
    form.push(
      `<p><strong>${escapeHtml(t(locale, 'oauth.consent.workspace'))}:</strong> ${escapeHtml(only.name)}</p>`,
      `<input type="hidden" name="workspace" value="${escapeHtml(only.id)}">`,
    );
  } else {
    form.push(
      `<label for="workspace">${escapeHtml(t(locale, 'oauth.consent.workspace'))}</label>`,
      `<select id="workspace" name="workspace">${workspaces
        .map(
          (workspace) =>
            `<option value="${escapeHtml(workspace.id)}">${escapeHtml(workspace.name)} (${escapeHtml(t(locale, `role.${workspace.role}`))})</option>`,
        )
        .join('')}</select>`,
    );
  }
  // Cancel comes first: a bare Enter in the form must never be an Allow.
  form.push(
    '<div class="actions">',
    `<button type="submit" name="decision" value="deny">${escapeHtml(t(locale, 'oauth.consent.deny'))}</button>`,
    `<button type="submit" name="decision" value="allow" class="primary">${escapeHtml(t(locale, 'oauth.consent.allow'))}</button>`,
    '</div>',
    '</form>',
  );
  parts.push(form.join('\n'));
  parts.push(
    `<p class="muted signed">${escapeHtml(t(locale, 'oauth.consent.signedInAs', { email: input.email }))}</p>`,
  );

  return page(brand, locale, parts.join('\n'));
}
