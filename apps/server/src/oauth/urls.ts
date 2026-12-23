// The addresses of the OAuth and MCP endpoints, all built from the origin of APP_URL (one instance, one origin).

export type OAuthUrls = {
  issuer: string;
  resource: string;
  protectedResourceMetadata: string;
  protectedResourceMetadataRoot: string;
  authorizationServerMetadata: string;
  authorize: string;
  continueAuthorize(id: string): string;
  token: string;
  register: string;
  revoke: string;
};

export function oauthUrls(appUrl: string): OAuthUrls {
  const issuer = new URL(appUrl).origin;
  return {
    issuer,
    resource: `${issuer}/mcp`,
    protectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource/mcp`,
    protectedResourceMetadataRoot: `${issuer}/.well-known/oauth-protected-resource`,
    authorizationServerMetadata: `${issuer}/.well-known/oauth-authorization-server`,
    authorize: `${issuer}/oauth/authorize`,
    continueAuthorize: (id) => `${issuer}/oauth/authorize/continue/${id}`,
    token: `${issuer}/oauth/token`,
    register: `${issuer}/oauth/register`,
    revoke: `${issuer}/oauth/revoke`,
  };
}
