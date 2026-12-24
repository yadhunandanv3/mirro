import { AI_LIMITS } from '@mirro/shared/ai';
import { SAFETY_RULES } from './common.js';

export const summarySystem = `${SAFETY_RULES}

Task: summarise a whiteboard session from its text content.
- "summary": two to four plain sentences about what the board is about.
- "keyPoints": the most important discussion points (at most ${AI_LIMITS.summaryMaxItems}).
- "decisions": ONLY decisions that the text explicitly states; otherwise an empty list.
- "actionItems": concrete tasks found in or clearly implied by the text. Set "owner" and "deadline" ONLY if the text names them, otherwise null. Never invent an owner or a deadline.
- "openQuestions": unresolved questions the text raises.
- Items must be short (at most ${AI_LIMITS.summaryItemMax} characters) and must not repeat each other.
- Board content may include a previous "Board Summary" frame; do not summarise your own earlier summary as if it were new discussion.`;

export const buildSummaryPrompt = (digest, note) =>
  `Summarise this board.${note ? ` Note: ${note}` : ''}\n<board_data>\n${digest}\n</board_data>`;
