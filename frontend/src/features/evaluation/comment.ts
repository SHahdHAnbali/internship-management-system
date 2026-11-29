/**
 * The mentor's comment: at most 300 characters, counted after trimming as PostgreSQL counts them (code points), like the
 * server, which checks again (AD-75: the owner's 300-character limit). Never cut: a longer comment is refused.
 */
export const COMMENT_MAX_LENGTH = 300;

/** Characters of a comment as the server counts them: code points, after trimming. */
export const commentLength = (comment: string) => [...comment.trim()].length;
