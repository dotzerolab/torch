import { describe, expect, it } from 'vitest';
import { oauthUrls } from './urls.ts';

describe('oauthUrls', () => {
  it('builds every address from the origin of APP_URL', () => {
    const urls = oauthUrls('https://torch.example.test');
    expect(urls).toMatchObject({
      issuer: 'https://torch.example.test',
      resource: 'https://torch.example.test/mcp',
      protectedResourceMetadata:
        'https://torch.example.test/.well-known/oauth-protected-resource/mcp',
      protectedResourceMetadataRoot:
        'https://torch.example.test/.well-known/oauth-protected-resource',
      authorizationServerMetadata:
        'https://torch.example.test/.well-known/oauth-authorization-server',
      authorize: 'https://torch.example.test/oauth/authorize',
      token: 'https://torch.example.test/oauth/token',
      register: 'https://torch.example.test/oauth/register',
      revoke: 'https://torch.example.test/oauth/revoke',
    });
    expect(urls.continueAuthorize('abc_DEF-123')).toBe(
      'https://torch.example.test/oauth/authorize/continue/abc_DEF-123',
    );
  });

  it('urls drop a trailing slash and any path of APP_URL', () => {
    for (const appUrl of [
      'https://torch.example.test/',
      'https://torch.example.test/app',
      'https://torch.example.test/app/?x=1#y',
    ]) {
      const urls = oauthUrls(appUrl);
      expect(urls.issuer, appUrl).toBe('https://torch.example.test');
      expect(urls.resource, appUrl).toBe('https://torch.example.test/mcp');
    }
  });

  it('keeps a non-default port and an http dev origin', () => {
    expect(oauthUrls('http://localhost:5173').resource).toBe('http://localhost:5173/mcp');
  });
});
