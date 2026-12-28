import type { REFUSED_NAMES } from '../refused.ts';

/** One or more real names for every entry of the list. */
export const EXAMPLES: Record<(typeof REFUSED_NAMES)[number], string[]> = {
  '.env': ['.env'],
  '.env.*': ['.env.production', '.env.local', '.env.example'],
  '*.pem': ['server.pem'],
  '*.key': ['tls.key'],
  'id_rsa*': ['id_rsa', 'id_rsa.pub', 'id_rsa_old'],
  'id_ed25519*': ['id_ed25519'],
  'id_ecdsa*': ['id_ecdsa'],
  'id_dsa*': ['id_dsa'],
  '.npmrc': ['.npmrc'],
  '.netrc': ['.netrc'],
  '.pgpass': ['.pgpass'],
  'credentials*': ['credentials', 'credentials.json'],
  '.git-credentials': ['.git-credentials'],
  '.pypirc': ['.pypirc'],
  '.htpasswd': ['.htpasswd'],
  '*.p12': ['store.p12'],
  '*.pfx': ['store.pfx'],
  '*.kdbx': ['vault.kdbx'],
  '*.keystore': ['app.keystore'],
  '*.jks': ['app.jks'],
  '*.tfstate': ['terraform.tfstate'],
  '*.tfstate.backup': ['terraform.tfstate.backup'],
};
