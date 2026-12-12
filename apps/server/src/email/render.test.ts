import type { Brand } from '@torch/shared/brand';
import { loadBrand } from '@torch/shared/brand';
import { LOCALES, missingKeys } from '@torch/shared/i18n';
import { describe, expect, it } from 'vitest';
import { NOTIFICATION_KIND_IDS } from '../notifications/kinds.ts';
import { notificationLink, renderNotificationEmail } from './render.ts';

const acme: Brand = {
  productName: 'Acme Tasks',
  logoLight: '/acme/logo-light.svg',
  logoDark: '/acme/logo-dark.svg',
  favicon: '/acme/favicon.svg',
  accentColor: '#3366ff',
  emailSenderName: 'Acme Tasks',
  emailSenderAddress: 'no-reply@acme.example',
};
const APP_URL = 'https://app.example.test';
const base = {
  brand: acme,
  locale: 'en' as const,
  kind: 'handoff_received' as const,
  actorName: 'Ada Lovelace',
  title: 'Release notes',
  message: 'Please check page two',
  identifier: null,
  link: `${APP_URL}/inbox`,
};
const LINE_BREAK = /[\r\n\u2028\u2029]/;

describe('renderNotificationEmail', () => {
  it('a handoff mail carries the sender, the title, the one-line message, the brand and the link', () => {
    const mail = renderNotificationEmail(base);
    expect(mail.subject).toContain('Ada Lovelace');
    expect(mail.subject).toContain('Release notes');
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain('Ada Lovelace');
      expect(part).toContain('Release notes');
      expect(part).toContain('Please check page two');
      expect(part).toContain('Acme Tasks');
      expect(part).toContain(`${APP_URL}/inbox`);
    }
    expect(mail).not.toHaveProperty('to');
  });

  it('a handoff mail without a message has no message line', () => {
    const mail = renderNotificationEmail({ ...base, message: null });
    expect(mail.text).not.toContain('null');
    expect(mail.html).not.toContain('null');
  });

  it('an issue mail carries the identifier, the title and the actor, and never a comment text', () => {
    const mail = renderNotificationEmail({
      ...base,
      kind: 'mention',
      identifier: 'ENG-12',
      title: 'Fix the login',
      message: null,
      link: `${APP_URL}/issues/ENG-12`,
    });
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).toContain('ENG-12');
      expect(part).toContain('Fix the login');
    }
    expect(mail.text).toContain('Ada Lovelace');
    expect(mail.html).toContain('Ada Lovelace');
  });

  it('every kind renders in both languages with text, html and a subject, and no key shows through', () => {
    for (const locale of LOCALES) {
      for (const kind of NOTIFICATION_KIND_IDS) {
        const mail = renderNotificationEmail({
          ...base,
          locale,
          kind,
          identifier: kind.startsWith('handoff') ? null : 'ENG-1',
        });
        for (const part of [mail.subject, mail.text, mail.html]) {
          expect(part.length).toBeGreaterThan(0);
          expect(part).not.toMatch(/email\.[a-z]+\./);
          expect(part).not.toMatch(/\{\w+\}/);
        }
        expect(mail.html).toContain(`lang="${locale}"`);
      }
    }
  });

  it('Italian renders for locale it with no English fallback and no key missing', () => {
    expect(missingKeys().filter((m) => m.key.startsWith('email.'))).toEqual([]);
    const it = renderNotificationEmail({ ...base, locale: 'it' });
    const en = renderNotificationEmail({ ...base, locale: 'en' });
    expect(it.subject).not.toBe(en.subject);
    expect(it.text).not.toBe(en.text);
    expect(it.subject).toContain('Ada Lovelace');
  });

  it('subject never contains a line break even when the title and the sender name contain \\r\\n', () => {
    const hostile = renderNotificationEmail({
      ...base,
      actorName: 'Ada\r\nBcc: boss@example.test',
      title: 'Hi\r\nBcc: x@example.test Cc: y@example.test',
    });
    expect(hostile.subject).not.toMatch(LINE_BREAK);
    // The injected header text stays inside the one line of the subject, as plain words.
    expect(hostile.subject).toContain('Bcc: x@example.test');
    const issue = renderNotificationEmail({
      ...base,
      kind: 'assigned',
      identifier: 'ENG-1\r\nBcc: z@example.test',
      title: 'T\r\nBcc: x@example.test',
    });
    expect(issue.subject).not.toMatch(LINE_BREAK);
  });

  it('a product name with a line break stays on one line in the subject', () => {
    const mail = renderNotificationEmail({
      ...base,
      brand: { ...acme, productName: 'Acme\r\nBcc: x@example.test' },
    });
    expect(mail.subject).not.toMatch(LINE_BREAK);
  });

  it('a very long title is cut in the subject', () => {
    const mail = renderNotificationEmail({ ...base, title: 'x'.repeat(200) });
    expect(mail.subject.length).toBeLessThan(200);
    expect(mail.subject).toContain('…');
  });

  it('html escapes <script>, quotes and ampersands in title, message and names', () => {
    const mail = renderNotificationEmail({
      ...base,
      actorName: `Ada <img src=x onerror=alert(1)> "L" & 'M'`,
      title: `<script>alert('t')</script> & "q"`,
      message: `<b onclick="x()">hi</b> & 'bye'`,
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img');
    expect(mail.html).not.toContain('<b onclick');
    expect(mail.html).toContain(
      '&lt;script&gt;alert(&#39;t&#39;)&lt;/script&gt; &amp; &quot;q&quot;',
    );
    expect(mail.html).toContain(
      '&lt;b onclick=&quot;x()&quot;&gt;hi&lt;/b&gt; &amp; &#39;bye&#39;',
    );
    // The text part is plain text: nothing is escaped there.
    expect(mail.text).toContain(`<script>alert('t')</script> & "q"`);
  });

  it('text part and html part carry the same facts', () => {
    for (const kind of NOTIFICATION_KIND_IDS) {
      const isHandoff = kind.startsWith('handoff');
      const mail = renderNotificationEmail({
        ...base,
        kind,
        identifier: isHandoff ? null : 'ENG-7',
        message: isHandoff ? 'A one-line note' : null,
      });
      const facts = ['Ada Lovelace', 'Release notes', 'Acme Tasks', APP_URL];
      if (isHandoff) facts.push('A one-line note');
      else facts.push('ENG-7');
      for (const fact of facts) {
        expect(mail.text, `${kind} text: ${fact}`).toContain(fact);
        expect(mail.html, `${kind} html: ${fact}`).toContain(fact);
      }
    }
  });

  it('only the declared fields are used: a body or a file name handed in by mistake never shows', () => {
    const mail = renderNotificationEmail({
      ...base,
      body: 'BODY-MARKER-8841',
      fileNames: ['FILE-MARKER-7712.pdf'],
    } as never);
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toContain('BODY-MARKER-8841');
      expect(part).not.toContain('FILE-MARKER-7712');
    }
  });

  it('refuses a link that is not http or https', () => {
    for (const link of [
      'javascript:alert(1)',
      'data:text/html,x',
      '//evil.example',
      '/inbox',
      '',
    ]) {
      expect(() => renderNotificationEmail({ ...base, link })).toThrow();
    }
  });

  it('the accent colour is used only when it is a plain hex colour', () => {
    const bad = renderNotificationEmail({
      ...base,
      brand: { ...acme, accentColor: 'red;background:url(x)' },
    });
    expect(bad.html).not.toContain('url(x)');
  });

  it('brand name comes from the brand config', () => {
    const other = { ...acme, productName: 'Globex Work' };
    const mail = renderNotificationEmail({ ...base, brand: other });
    expect(mail.text).toContain('Globex Work');
    expect(mail.html).toContain('Globex Work');
    expect(mail.text).not.toContain('Acme Tasks');
    const shipped = loadBrand({});
    const mine = renderNotificationEmail({ ...base, brand: shipped });
    expect(mine.text).toContain(shipped.productName);
  });
});

describe('notificationLink', () => {
  it('starts with APP_URL and takes no request header: the address is configuration', () => {
    expect(notificationLink(APP_URL, { kind: 'handoff_received' })).toBe(`${APP_URL}/inbox`);
    expect(notificationLink(`${APP_URL}/`, { kind: 'handoff_nudged' })).toBe(`${APP_URL}/inbox`);
    expect(notificationLink(APP_URL, { kind: 'mention', identifier: 'ENG-12' })).toBe(
      `${APP_URL}/issues/ENG-12`,
    );
    // No request, no header, no host argument exists to be given.
    expect(notificationLink.length).toBe(2);
  });

  it('encodes what it puts in the path', () => {
    const link = notificationLink(APP_URL, { kind: 'assigned', identifier: 'A/../B-1?x=#' });
    expect(link.startsWith(`${APP_URL}/issues/`)).toBe(true);
    expect(link).not.toMatch(/\/\.\.\//);
    expect(link).not.toContain('?');
    expect(link).not.toContain('#');
  });

  it('keeps a path prefix of APP_URL', () => {
    expect(notificationLink('https://example.test/torch', { kind: 'handoff_done' })).toBe(
      'https://example.test/torch/inbox',
    );
  });
});
