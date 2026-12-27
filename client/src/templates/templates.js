/**
 * Whiteboard templates (Phase 11B). A template is plain data: a list of native Mirro objects (frames, sticky notes, shapes, text, connectors) with
 * coordinates relative to the template's own top-left corner. Nothing here is an image or a background: inserting a template creates ordinary,
 * fully editable objects, so everything that works on objects (editing, moving, undo, collaboration, comments, export) works on them.
 *
 * `parent` names a frame item (the child's CENTRE lies inside that frame, which is Mirro's frame-membership rule); `from` and `to` name items a
 * connector is attached to. Keys exist only to wire these references together; the real object ids are generated when the template is inserted.
 */

const STICKY_W = 180;
const STICKY_H = 150;

/** A text-bearing sticky note item. */
const note = (key, x, y, text, fill, parent, extra = {}) => ({ key, type: 'sticky', x, y, w: STICKY_W, h: STICKY_H, text, fill, parent, ...extra });
const heading = (key, x, y, w, text, fontSize = 32, color = '#0F172A') => ({ key, type: 'text', x, y, w, h: Math.round(fontSize * 1.6), text, fontSize, color, align: 'left' });

// ---- Retrospective -------------------------------------------------------------------------------------------------------------------------------
const RETRO_COLS = [
  { key: 'well', title: 'What went well?', fill: 'rgba(34,197,94,0.08)', stroke: '#22C55E', note: '#BBF7D0', prompts: ['Shipped the new onboarding flow on time', 'Great pairing and fast code reviews', 'Stand-ups stayed short and useful', 'Customers noticed the faster page loads'] },
  { key: 'improve', title: 'What could improve?', fill: 'rgba(234,179,8,0.10)', stroke: '#EAB308', note: '#FEF08A', prompts: ['Too many meetings in the middle of the week', 'Acceptance criteria were unclear on two tickets', 'Deployments are still manual', 'Design feedback arrived late'] },
  { key: 'actions', title: 'Action items', fill: 'rgba(59,130,246,0.08)', stroke: '#3B82F6', note: '#BFDBFE', prompts: ['Alex: write the release checklist by Friday', 'Sam: automate the staging deploy', 'Team: cap meetings at two per week', 'Priya: draft an acceptance-criteria template'] },
];
const COL_W = 420; const COL_GAP = 30; const COL_H = 580;

function retrospective() {
  const items = [
    heading('title', 0, 0, 900, 'Team Retrospective'),
    heading('subtitle', 0, 58, 1200, 'Add a note to each column, then turn the best ideas into action items.', 18, '#475569'),
  ];
  RETRO_COLS.forEach((c, i) => {
    const x = i * (COL_W + COL_GAP); const y = 140; // 140 leaves room for the title lines and the frame's own title above the frame
    items.push({ key: `frame-${c.key}`, type: 'frame', x, y, w: COL_W, h: COL_H, text: c.title, fill: c.fill, stroke: c.stroke, strokeWidth: 2 });
    c.prompts.forEach((text, n) => items.push(note(`${c.key}-${n}`, x + 20 + (n % 2) * (STICKY_W + 20), y + 40 + Math.floor(n / 2) * (STICKY_H + 20), text, c.note, `frame-${c.key}`)));
  });
  return items;
}

// ---- User journey map ----------------------------------------------------------------------------------------------------------------------------
const STAGES = ['Discovery', 'Registration', 'First use', 'Engagement', 'Retention'];
const LANES = [
  { key: 'actions', title: 'User actions', fill: 'rgba(59,130,246,0.07)', stroke: '#3B82F6', note: '#BFDBFE', cells: ['Sees a post about Mirro and opens the site', 'Fills in the sign-up form', 'Creates a first board and adds notes', 'Invites teammates and runs a workshop', 'Comes back to the same board every sprint'] },
  { key: 'thoughts', title: 'Thoughts and feelings', fill: 'rgba(168,85,247,0.07)', stroke: '#A855F7', note: '#E9D5FF', cells: ['“Looks promising, is it really free?”', '“Please keep this quick.”', '“Nice, this is easy to use.”', '“My team can see everything live.”', '“I would be lost without it.”'], },
  { key: 'pain', title: 'Pain points', fill: 'rgba(239,68,68,0.07)', stroke: '#EF4444', note: '#FECACA', cells: ['Hard to tell how it differs from other tools', 'Another password to remember', 'Unsure which tool to pick first', 'Hard to find an old board', 'Wants templates for recurring meetings'] },
  { key: 'opps', title: 'Opportunities', fill: 'rgba(34,197,94,0.07)', stroke: '#22C55E', note: '#BBF7D0', cells: ['Short demo board on the landing page', 'Offer sign-in with an existing account', 'Start every new board with a guided template', 'Board search and recent activity', 'Suggest a retrospective template each sprint'] },
];
const CELL_W = 210; const CELL_PITCH = 240; const LANE_PAD = 20; const LANE_H = 170; const LANE_GAP = 60;

function journey() {
  const laneW = LANE_PAD * 2 - 20 + CELL_PITCH * (STAGES.length - 1) + CELL_W + 20; // 20 + 4*240 + 210 + 20
  const items = [
    heading('title', 0, 0, 900, 'User Journey Map'),
    heading('subtitle', 0, 58, 1200, 'One column per stage, one lane per question. Replace the examples with what you learn from users.', 18, '#475569'),
  ];
  STAGES.forEach((name, i) => items.push({ key: `stage-${i}`, type: 'rect', x: LANE_PAD + i * CELL_PITCH, y: 140, w: CELL_W, h: 60, text: name, fill: '#E0E7FF', stroke: '#6366F1', strokeWidth: 2, fontSize: 18, color: '#312E81', align: 'center' }));
  STAGES.slice(1).forEach((_, i) => items.push({ key: `flow-${i}`, type: 'connector', x: 0, y: 0, w: 1, h: 1, from: `stage-${i}`, to: `stage-${i + 1}`, stroke: '#6366F1', strokeWidth: 2 }));
  LANES.forEach((lane, l) => {
    const y = 270 + l * (LANE_H + LANE_GAP); // 270: header row, then room for each lane's own title above its frame
    items.push({ key: `lane-${lane.key}`, type: 'frame', x: 0, y, w: laneW, h: LANE_H, text: lane.title, fill: lane.fill, stroke: lane.stroke, strokeWidth: 2 });
    lane.cells.forEach((text, i) => items.push({ key: `${lane.key}-${i}`, type: 'sticky', x: LANE_PAD + i * CELL_PITCH, y: y + 20, w: CELL_W, h: 130, text, fill: lane.note, parent: `lane-${lane.key}` }));
  });
  return items;
}

export const TEMPLATES = Object.freeze([
  { id: 'retrospective', name: 'Retrospective', description: 'Three columns for a team retrospective: what went well, what could improve, and action items, with example notes to replace.', build: retrospective },
  { id: 'user-journey', name: 'User Journey Map', description: 'Five stages (Discovery to Retention) across four lanes: user actions, thoughts and feelings, pain points and opportunities.', build: journey },
]);

export const templateById = (id) => TEMPLATES.find((t) => t.id === id) ?? null;

/** Bounds of a template's items, including the title a frame draws above itself. */
export function templateBounds(items) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const o of items) {
    if (o.type === 'connector') continue;
    x0 = Math.min(x0, o.x); y0 = Math.min(y0, o.y - (o.type === 'frame' ? 26 : 0)); x1 = Math.max(x1, o.x + o.w); y1 = Math.max(y1, o.y + o.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
