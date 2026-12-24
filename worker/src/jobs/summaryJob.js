import { AI_LIMITS, AI_RESPONSE_SCHEMAS, summaryOutputSchema } from '@mirro/shared/ai';
import { summaryOps, planSummaryLayout } from '../layout/summaryLayout.js';
import { buildSummaryPrompt, summarySystem } from '../prompts/summaryPrompt.js';

const SUMMARY_TITLE = 'Board Summary';
const clip = (t, n) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const label = (o) => clip(o.text, 60) || `${o.type}`;

/**
 * Build the text the model sees: frame titles with the notes inside them, loose text, and connector relationships. No
 * coordinates, ids, user ids or timestamps are sent. Earlier AI-made summary frames are left out so the model does not
 * summarise its own previous summary. Input is bounded; what does not fit is counted and reported to the model and the user.
 */
export function buildDigest(objects) {
  const summaryFrames = new Set(objects.filter((o) => o.type === 'frame' && o.aiJobId && o.text === SUMMARY_TITLE).map((o) => o.id));
  const usable = objects.filter((o) => !summaryFrames.has(o.id) && !summaryFrames.has(o.parentId));
  const byId = new Map(usable.map((o) => [o.id, o]));
  const reading = (a, b) => a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : 1);
  const frames = usable.filter((o) => o.type === 'frame').sort(reading);
  const textual = (o) => o.type !== 'connector' && o.type !== 'frame' && clip(o.text, 1) !== '';
  const lines = [];
  let chars = 0;
  let included = 0;
  let omitted = 0;
  const add = (line) => {
    if (chars + line.length + 1 > AI_LIMITS.summaryInputMaxChars || included >= AI_LIMITS.summaryMaxObjects) {
      omitted++;
      return;
    }
    lines.push(line);
    chars += line.length + 1;
    included++;
  };
  const kind = (o) => (o.type === 'sticky' ? 'note' : o.type === 'text' ? 'text' : 'shape');
  for (const f of frames) {
    const kids = usable.filter((o) => o.parentId === f.id && textual(o)).sort(reading);
    lines.push(`## Frame: ${clip(f.text, 80) || '(untitled)'}`);
    for (const k of kids) add(`- ${kind(k)}: ${clip(k.text, AI_LIMITS.summaryObjectTextMax)}`);
  }
  const loose = usable.filter((o) => textual(o) && !(o.parentId && byId.get(o.parentId)?.type === 'frame')).sort(reading);
  if (loose.length) {
    lines.push('## Not in a frame');
    for (const o of loose) add(`- ${kind(o)}: ${clip(o.text, AI_LIMITS.summaryObjectTextMax)}`);
  }
  const links = usable.filter((o) => o.type === 'connector' && o.from?.id && o.to?.id && byId.has(o.from.id) && byId.has(o.to.id));
  if (links.length) {
    lines.push('## Connections');
    for (const c of links) add(`- ${label(byId.get(c.from.id))} -> ${label(byId.get(c.to.id))}${clip(c.text, 40) ? ` (${clip(c.text, 40)})` : ''}`);
  }
  const hasText = frames.some((f) => clip(f.text, 1)) || usable.some(textual);
  return { digest: lines.join('\n'), included, omitted, hasText };
}

export const summaryJob = {
  type: 'summary',
  system: summarySystem,
  schema: AI_RESPONSE_SCHEMAS.summary,
  outputSchema: summaryOutputSchema,

  prepare({ objects }) {
    const d = buildDigest(objects);
    return { ...d, others: objects };
  },

  /** An empty board is answered without calling the model (and without spending quota). */
  skipModel: (input) => !input.hasText,
  emptyResult: () => ({ empty: true, message: 'The board has no text to summarise yet.' }),

  userPrompt: (input) => buildSummaryPrompt(input.digest, input.omitted ? `${input.omitted} further items were left out because the board is large.` : ''),

  validate(output, input) {
    const dedupe = (items) => [...new Set(items.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean))];
    return {
      summary: output.summary.replace(/\s+/g, ' ').trim(),
      keyPoints: dedupe(output.keyPoints),
      decisions: dedupe(output.decisions),
      actionItems: output.actionItems.map((a) => ({ task: a.task.replace(/\s+/g, ' ').trim(), owner: a.owner, deadline: a.deadline })),
      openQuestions: dedupe(output.openQuestions),
      omitted: input.omitted,
    };
  },

  plan(valid, input) {
    const plan = planSummaryLayout({ output: valid, others: input.others });
    return { ops: summaryOps(plan), bounds: plan.bounds, meta: { omitted: input.omitted, actionItems: valid.actionItems.length }, summary: valid };
  },
};
