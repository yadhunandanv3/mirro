import { AI_LIMITS } from '@mirro/shared/ai';
import { SAFETY_RULES, defang } from './common.js';

export const diagramSystem = `${SAFETY_RULES}

Task: turn the user's request into a diagram made of nodes and directed edges.
- At most ${AI_LIMITS.diagramMaxNodes} nodes and ${AI_LIMITS.diagramMaxEdges} edges. Prefer a clear diagram of 4 to 12 nodes.
- Each node has a unique lowercase "key" (letters, digits, underscore), a short "label" (at most ${AI_LIMITS.labelMax} characters) and a "type": "rect" for services, processes and steps, "ellipse" for data stores, queues, users, start and end points.
- Each edge goes "from" one node key "to" another existing node key. An optional short "label" may describe the connection.
- Every node should take part in at least one edge unless the diagram is a single node.`;

export const buildDiagramPrompt = (prompt) => `Create the diagram requested below.\n<user_request>\n${defang(prompt)}\n</user_request>`;
