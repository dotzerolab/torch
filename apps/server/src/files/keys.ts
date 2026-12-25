// The two keys of an attachment in the storage. The browser may write one of them and only that one: the staging key,
// under a prefix of its own so the bucket can expire what is left there (a lifecycle filter is a key prefix). The
// published key is written by the server alone, with a copy made inside the storage after the staged object passed
// the checks, and nothing the browser holds can write it.

/** Where the browser puts a file first; the bucket expires everything under it after a day. */
export const UPLOAD_PREFIX = 'uploads/';

/** The key a presigned upload request names. */
export const stagingKeyOf = (workspaceId: string, attachmentId: string) =>
  `${UPLOAD_PREFIX}${workspaceId}/${attachmentId}`;

/** The key of a verified file: what the row stores and what reads are signed for. */
export const finalKeyOf = (workspaceId: string, attachmentId: string) =>
  `workspaces/${workspaceId}/attachments/${attachmentId}`;

/** The key of a verified handoff file: written by the server alone, like `finalKeyOf`. */
export const handoffFinalKeyOf = (workspaceId: string, fileId: string) =>
  `workspaces/${workspaceId}/handoffs/${fileId}`;

/**
 * The key one complete attempt copies a staged handoff file to. Every attempt has its own, so a second attempt (a retry,
 * a double click, a late request) can never write over a file another attempt already published: the row points at the
 * key of the attempt that won, and nothing writes that key again.
 */
export const handoffAttemptKeyOf = (workspaceId: string, fileId: string, attemptId: string) =>
  `workspaces/${workspaceId}/handoffs/${fileId}/${attemptId}`;

/**
 * The key of a file an import copied in: one per row of `embedded_file` (the column is unique), written by the server
 * alone. Outside the staging prefix, so the bucket never expires it.
 */
export const importedFileKeyOf = (workspaceId: string, embeddedFileId: string) =>
  `workspaces/${workspaceId}/imported/${embeddedFileId}`;
