import { AI_LIMITS } from '@mirro/shared/ai';
import { SAFETY_RULES, defang } from './common.js';

export const clusterSystem = `${SAFETY_RULES}

Task: group the sticky notes into meaningful themes.
- Every note id from the input must appear in exactly one group. Copy each id exactly as given.
- Create between 2 and ${AI_LIMITS.clusterMaxThemes} groups, each with a short, specific label (at most ${AI_LIMITS.labelMax} characters, no quotes).
- Do not create empty groups. Do not invent ids.`;

export function buildClusterPrompt(notes) {
  const lines = notes.map((n) => JSON.stringify({ id: n.id, text: defang(n.text).slice(0, AI_LIMITS.noteTextMax) }));
  return `Group these ${notes.length} sticky notes by theme.\n<board_data>\n${lines.join('\n')}\n</board_data>`;
}
