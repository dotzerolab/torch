// A file an import copied into a text, shown where the text refers to it as `embed:<uuid>`. The address is built here from
// the workspace the shell is showing and the id, never from the text: the text decides which file, not where it is read.
// The address is the server's own `/files/<id>` route, which checks that the reader may see the text the file belongs to and
// redirects to a short-lived address; this page never holds one.
import { type ReactNode, useContext, useState } from 'react';
import { useT } from '../design/locale.tsx';
import { ShellContext } from '../shell/ShellContext.ts';

/** `embed:` and a UUID, and nothing else: no path, query, fragment, space or second address. */
const EMBED =
  /^embed:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$/;

/** The file id a reference names, or null when the address is anything but a strict `embed:<uuid>`. */
export function embeddedFileId(url: string | null | undefined): string | null {
  return EMBED.exec(url ?? '')?.[1]?.toLowerCase() ?? null;
}

const address = (workspaceId: string, id: string, inline: boolean) =>
  `/api/w/${workspaceId}/files/${id}${inline ? '?inline=1' : ''}`;

/** The workspace the shell is showing, or null outside it (a reference then reads as its text). */
function useWorkspaceId(): string | null {
  return useContext(ShellContext)?.workspace.id ?? null;
}

function FileLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {children}
    </a>
  );
}

/** `[name](embed:id)`: a link that opens the file in a new tab. */
export function EmbeddedFileLink({ id, children }: { id: string; children?: ReactNode }) {
  const workspaceId = useWorkspaceId();
  if (!workspaceId) return <span>{children}</span>;
  return <FileLink href={address(workspaceId, id, false)}>{children}</FileLink>;
}

/**
 * `![alt](embed:id)`: the picture, loaded when it comes near the screen, at most 480 px high; a click opens the file. A file
 * the server will not show as a picture (any type but a raster image) fails to load, and the picture becomes a link.
 */
export function EmbeddedImage({ id, alt }: { id: string; alt: string }) {
  const workspaceId = useWorkspaceId();
  const t = useT();
  const [failed, setFailed] = useState(false);
  if (!workspaceId) return <span>{alt}</span>;
  const open = address(workspaceId, id, false);
  if (failed) return <FileLink href={open}>{alt || t('attachments.title')}</FileLink>;
  return (
    <FileLink href={open}>
      <img
        className="md-embedded-image"
        src={address(workspaceId, id, true)}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    </FileLink>
  );
}
