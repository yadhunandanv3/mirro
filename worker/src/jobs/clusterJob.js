import { AI_LIMITS, AI_RESPONSE_SCHEMAS, clusterOutputSchema } from '@mirro/shared/ai';
import { clusterOps, planClusterLayout } from '../layout/clusterLayout.js';
import { buildClusterPrompt, clusterSystem } from '../prompts/clusterPrompt.js';
import { JobError } from './errors.js';

export const clusterJob = {
  type: 'cluster',
  system: clusterSystem,
  schema: AI_RESPONSE_SCHEMAS.cluster,
  outputSchema: clusterOutputSchema,

  /** The eligible notes: selected ids that currently exist and are sticky notes. Everything else is ignored. */
  prepare({ objects, params }) {
    const wanted = new Set(params.selectedIds);
    const notes = objects.filter((o) => wanted.has(o.id) && o.type === 'sticky');
    if (notes.length < AI_LIMITS.clusterMinNotes) throw new JobError('not_enough_notes', `Select at least ${AI_LIMITS.clusterMinNotes} sticky notes (${notes.length} of the selection still exist as sticky notes)`);
    if (notes.length > AI_LIMITS.clusterMaxNotes) throw new JobError('too_many_notes', `Select at most ${AI_LIMITS.clusterMaxNotes} sticky notes`);
    return { notes: notes.map((n) => ({ id: n.id, text: n.text ?? '', x: n.x, y: n.y, w: n.w, h: n.h, parentId: n.parentId ?? null })), others: objects.filter((o) => !wanted.has(o.id) || o.type !== 'sticky') };
  },

  userPrompt: (input) => buildClusterPrompt(input.notes),

  /** Every input id exactly once, nothing invented, no empty or duplicate-named confusion. */
  validate(output, input) {
    const known = new Set(input.notes.map((n) => n.id));
    const seen = new Set();
    for (const c of output.clusters) {
      for (const id of c.noteIds) {
        if (!known.has(id)) throw new JobError('invalid_output', 'The AI referred to a note that was not part of the selection');
        if (seen.has(id)) throw new JobError('invalid_output', 'The AI placed one note in more than one group');
        seen.add(id);
      }
    }
    if (seen.size !== known.size) throw new JobError('invalid_output', `The AI did not place all notes into groups (${seen.size} of ${known.size})`);
    return { clusters: output.clusters.map((c) => ({ label: c.label.replace(/\s+/g, ' '), noteIds: c.noteIds })) };
  },

  plan(valid, input) {
    const plan = planClusterLayout({ notes: input.notes, clusters: valid.clusters, others: input.others });
    return {
      ops: clusterOps(plan),
      bounds: plan.bounds,
      meta: { themes: plan.frames.map((f) => ({ label: f.title, notes: f.noteIds.length })), placedBelowExisting: plan.moved },
    };
  },
};
