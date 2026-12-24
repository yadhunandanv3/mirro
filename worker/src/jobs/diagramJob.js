import { AI_RESPONSE_SCHEMAS, diagramOutputSchema } from '@mirro/shared/ai';
import { diagramOps, planDiagramLayout } from '../layout/diagramLayout.js';
import { buildDiagramPrompt, diagramSystem } from '../prompts/diagramPrompt.js';
import { JobError } from './errors.js';

export const diagramJob = {
  type: 'diagram',
  system: diagramSystem,
  schema: AI_RESPONSE_SCHEMAS.diagram,
  outputSchema: diagramOutputSchema,

  prepare({ objects, params }) {
    return { prompt: params.prompt, viewport: params.viewport, others: objects };
  },

  userPrompt: (input) => buildDiagramPrompt(input.prompt),

  /** Unique keys, edges that point at real nodes. The model's keys are replaced by n0, n1, ... (Mirro makes the real ids). */
  validate(output) {
    const index = new Map();
    output.nodes.forEach((n, i) => {
      const k = n.key.trim().toLowerCase();
      if (index.has(k)) throw new JobError('invalid_output', 'The AI produced two diagram nodes with the same key');
      index.set(k, `n${i}`);
    });
    const edges = output.edges.map((e) => {
      const from = index.get(e.from.trim().toLowerCase());
      const to = index.get(e.to.trim().toLowerCase());
      if (!from || !to) throw new JobError('invalid_output', 'The AI produced a connection to a node that does not exist');
      return { from, to, ...(e.label ? { label: e.label } : {}) };
    });
    const nodes = output.nodes.map((n, i) => ({ key: `n${i}`, label: n.label.replace(/\s+/g, ' '), type: n.type }));
    return { nodes, edges };
  },

  plan(valid, input) {
    const plan = planDiagramLayout({ diagram: valid, viewport: input.viewport, others: input.others });
    return { ops: diagramOps(plan), bounds: plan.bounds, meta: { nodes: plan.nodes.length, edges: plan.edges.length, layout: plan.rankdir, placedAwayFromViewport: plan.moved } };
  },
};
