// What the admin routes and the operator command line show about a service account and its tokens. A token is shown by
// its prefix and its last use; the hash and the secret never appear here. What they accept is in
// `@torch/shared/mutations/admin` (`serviceAccountCreateInput` and the others).

export type ServiceTokenDto = {
  id: string;
  name: string;
  /** The first characters of the secret: enough to tell tokens apart, not enough to use one. */
  prefix: string;
  rateLimitPerMinute: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type ServiceAccountDto = {
  id: string;
  name: string;
  handle: string;
  teamIds: string[];
  createdAt: string;
  deactivatedAt: string | null;
  tokens: ServiceTokenDto[];
};
