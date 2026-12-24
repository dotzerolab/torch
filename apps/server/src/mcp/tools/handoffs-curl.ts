// The upload line `attachment_upload_url` hands to a client: one curl command the person's own shell runs.
//
// Every value in it comes from somebody else (the storage that signed the form, the path a client names), and the line
// is typed into a shell on the person's machine. Two languages read it, and each needs its own care:
//
//   - the shell: every value is single-quoted (`shellQuote`), so nothing in it is a command, a variable or a glob;
//   - curl: `-F 'k=v'` reads a value that starts with `@` or `<` as a local file to send, and `;` and `,` in it are
//     syntax (`;type=`, `;filename=`). A field is therefore always `--form-string 'k=v'`, which is literal. The file
//     is the one `-F`: `file=@"<path>"`, the path inside curl's own double quotes (where `;` and `,` are text) with
//     `\` and `"` escaped. The path starts with `./`, so a name that begins with `-` is a file and `-` alone is not
//     the standard input. `--globoff` keeps `{}` and `[]` in the URL or a name from being read as a range.
import type { UploadRequest } from '../../files/storage.ts';

/** A single-quoted shell word: the only character that needs care inside single quotes is the single quote itself. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

// A field or header name is a token: nothing that curl or the shell could read as syntax.
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const curlQuoted = (value: string): string =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/**
 * The curl command that sends the file at `path` (relative to the folder the line is run from) the way the storage
 * asked for it: a form POST (fields first, the file last) or a PUT with headers. Throws on a field or header name that
 * is not a plain token: the storage never sends one, and a line must not be built around one.
 */
export function uploadCurlLine(upload: UploadRequest, path: string): string {
  const local = `./${path}`;
  const head = ['curl', '-sS', '--globoff'];
  if (upload.method === 'PUT') {
    const headers = Object.entries(upload.headers ?? {}).map(([name, value]) => {
      if (!TOKEN.test(name)) throw new Error('an upload header name is not a plain token');
      return `-H ${shellQuote(`${name}: ${value}`)}`;
    });
    return [
      ...head,
      '-X PUT',
      `--url ${shellQuote(upload.url)}`,
      ...headers,
      `--data-binary ${shellQuote(`@${local}`)}`,
    ].join(' ');
  }
  const fields = Object.entries(upload.fields ?? {}).map(([name, value]) => {
    if (!TOKEN.test(name)) throw new Error('an upload field name is not a plain token');
    return `--form-string ${shellQuote(`${name}=${value}`)}`;
  });
  return [
    ...head,
    `--url ${shellQuote(upload.url)}`,
    ...fields,
    `-F ${shellQuote(`file=@${curlQuoted(local)}`)}`,
  ].join(' ');
}
