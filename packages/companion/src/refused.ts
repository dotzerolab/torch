// Files that are left on the computer because their name says they hold secrets. This is the one list. A file named
// directly is refused; one found inside a folder that is sent is left out and listed. It goes by names only: a secret
// kept under another name is not recognised.

/** File or folder names; `*` stands for any run of characters. */
export const REFUSED_NAMES = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'id_dsa*',
  '.npmrc',
  '.netrc',
  '.pgpass',
  'credentials*',
  '.git-credentials',
  '.pypirc',
  '.htpasswd',
  '*.p12',
  '*.pfx',
  '*.kdbx',
  '*.keystore',
  '*.jks',
  '*.tfstate',
  '*.tfstate.backup',
  '*.env',
  '.envrc',
  '.mcp.json',
  '.yarnrc.yml',
  '.vault-token',
  '.dockercfg',
  '.s3cfg',
  '.boto',
  '.my.cnf',
  '.terraformrc',
  '*.ppk',
  '*.p8',
  '*_history',
  'secrets',
  'secrets.*',
  'service-account*.json',
  'service_account*.json',
] as const;

/** Folders nothing is read from, wherever they are; two names mean one inside the other. */
export const REFUSED_FOLDERS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.git',
  '.kube',
  '.docker',
  '.azure',
  '.config/gcloud',
  '.config/gh',
  '.config/op',
  '.password-store',
  '.terraform.d',
] as const;

/**
 * A name as a disk that ignores case may read it: compatibility letters folded (a long s opens `.ssh`), then case in
 * both directions.
 */
export const foldName = (name: string): string =>
  name.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase();

const pattern = (glob: string) => new RegExp(`^${glob.split('*').map(escaped).join('.*')}$`, 's');
const escaped = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const NAMES = REFUSED_NAMES.map(pattern);
const FOLDERS = REFUSED_FOLDERS.map((entry) => entry.split('/'));

export function isRefusedName(name: string): boolean {
  const folded = foldName(name);
  return NAMES.some((one) => one.test(folded));
}

/** True when one of the refused folders is among these names, in this order. */
export function inRefusedFolder(segments: readonly string[]): boolean {
  const folded = segments.map(foldName);
  return FOLDERS.some((names) =>
    folded.some((_, start) => names.every((name, index) => folded[start + index] === name)),
  );
}
