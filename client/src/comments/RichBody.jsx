import { bodyParts } from '@mirro/shared/comments';

/**
 * A comment's text. It is ALWAYS rendered as text: React escapes it, so HTML or script in a comment is shown literally and never run.
 * A mention shows the person's CURRENT name (from the server's `users` map), falling back to the name stored in the token.
 */
export default function RichBody({ body, users = {}, className = '' }) {
  return (
    <p className={`whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800 ${className}`} data-testid="comment-body">
      {bodyParts(body ?? '').map((part, i) =>
        part.mention ? (
          <span key={i} data-testid="comment-mention" data-user-id={part.mention.userId} className="rounded bg-indigo-50 px-1 font-medium text-indigo-700">
            @{users[part.mention.userId]?.name ?? part.mention.name}
          </span>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </p>
  );
}
