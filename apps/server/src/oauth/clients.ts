// How a client_id becomes a known client. This file grows with the sealed registration (B4); the shape of a resolved
// client is here so the metadata-document fetch (cimd.ts) can return it.

export type ResolvedClient = {
  clientId: string;
  /** `cimd`: the id is an https address of a metadata document. `dcr`: the id is a sealed registration. */
  kind: 'cimd' | 'dcr';
  /** Sanitised name, safe to show on the consent page. */
  name: string;
  redirectUris: string[];
  authMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
};
