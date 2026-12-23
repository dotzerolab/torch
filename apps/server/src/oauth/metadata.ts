// The two public documents a client reads before it connects: where the protected resource is and which authorization
// server issues tokens for it (RFC 9728, RFC 8414). They name the instance's own addresses and scopes, nothing else.
import type { Brand } from '@torch/shared/brand';
import { OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import type { OAuthUrls } from './urls.ts';

const AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'];

export function protectedResourceMetadata(urls: OAuthUrls, brand: Brand) {
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: [...OFFERED_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: brand.productName,
  };
}

export function authorizationServerMetadata(urls: OAuthUrls) {
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorize,
    token_endpoint: urls.token,
    registration_endpoint: urls.register,
    revocation_endpoint: urls.revoke,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    // PKCE with S256 is required of every client; there is no "plain".
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: [...OFFERED_SCOPES],
    // A client_id may be the https address of the client's own metadata document (cimd.ts).
    client_id_metadata_document_supported: true,
    // The authorization response carries `iss` (RFC 9207).
    authorization_response_iss_parameter_supported: true,
  };
}
