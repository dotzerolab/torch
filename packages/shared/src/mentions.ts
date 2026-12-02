// What the mention menu reads: the people a team can see, answered by the server so that "who can see the team" is decided
// in one place. Handles are plain text in a description or a comment; nothing about a mention is stored beside the text.
// No Node imports: this file reaches the browser bundle.

/** One person who can be mentioned in a team. Never an email, a role or a time zone. */
export type MentionCandidateDto = {
  id: string;
  name: string;
  handle: string;
};

export type MentionCandidatesDto = { members: MentionCandidateDto[] };
