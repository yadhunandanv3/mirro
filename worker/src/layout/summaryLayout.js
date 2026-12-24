import { findFreeSpot, obstaclesOf, textHeight } from './text.js';

const FRAME_W = 780;
const PAD = 28;
const INNER = FRAME_W - PAD * 2;
const BODY_FONT = 16;
const HEAD_FONT = 20;
const STICKY_W = 224;
const STICKY_H = 148;
const GAP = 20;

const bullets = (items) => (items.length ? items.map((t) => `• ${t}`).join('\n') : 'None stated on the board.');

/**
 * The summary frame: a title text, the summary paragraph, then a heading and a text block for key points, decisions and
 * open questions, and one editable sticky note per action item (owner and deadline only when the model was given them).
 * Every text object is sized from its content so nothing overflows its box.
 */
export function planSummaryLayout({ output, others }) {
  const parts = []; // {kind:'text'|'sticky', ...} with positions relative to the frame's top-left
  let y = PAD;
  const text = (t, { fontSize = BODY_FONT, bold = false, color } = {}) => {
    const h = textHeight(t, INNER, fontSize, 6);
    parts.push({ kind: 'text', x: PAD, y, w: INNER, h, text: t, fontSize, ...(bold ? { align: 'left' } : {}), ...(color ? { color } : {}) });
    y += h + 6;
  };
  const heading = (t) => {
    y += 10;
    text(t, { fontSize: HEAD_FONT, bold: true, color: '#4338CA' });
  };

  text(output.summary, { fontSize: BODY_FONT });
  heading('Key discussion points');
  text(bullets(output.keyPoints));
  heading('Decisions');
  text(bullets(output.decisions));
  heading('Action items');
  if (output.actionItems.length) {
    const cols = Math.max(1, Math.floor((INNER + GAP) / (STICKY_W + GAP)));
    output.actionItems.forEach((a, i) => {
      const extra = [a.owner ? `Owner: ${a.owner}` : null, a.deadline ? `Due: ${a.deadline}` : null].filter(Boolean);
      const body = [a.task, ...extra].join('\n');
      const lines = textHeight(body, STICKY_W - 24, 16, 12);
      parts.push({ kind: 'sticky', x: PAD + (i % cols) * (STICKY_W + GAP), y: y + Math.floor(i / cols) * (STICKY_H + GAP), w: STICKY_W, h: Math.max(STICKY_H, lines + 16), text: body, fill: '#FEF08A' });
    });
    const rows = Math.ceil(output.actionItems.length / cols);
    const rowH = Math.max(STICKY_H, ...parts.filter((p) => p.kind === 'sticky').map((p) => p.h));
    // stickies of one row share the tallest height so the grid stays tidy
    for (const p of parts) if (p.kind === 'sticky') p.h = rowH;
    y += rows * rowH + (rows - 1) * GAP + 6;
  } else text('None found on the board.');
  heading('Open questions');
  text(bullets(output.openQuestions));
  const frameH = y + PAD;

  const spot = findFreeSpot({ x: 80, y: 80 }, { w: FRAME_W, h: frameH + 40 }, obstaclesOf(others), { margin: 60 });
  const ox = spot.x;
  const oy = spot.y;
  return { frame: { x: ox, y: oy, w: FRAME_W, h: frameH }, parts: parts.map((p) => ({ ...p, x: ox + p.x, y: oy + p.y })), bounds: { x: ox, y: oy - 34, w: FRAME_W, h: frameH + 34 }, moved: spot.moved };
}

export function summaryOps(plan) {
  return [
    { op: 'createFrame', key: 'sf', title: 'Board Summary', x: plan.frame.x, y: plan.frame.y, w: plan.frame.w, h: plan.frame.h, fill: '#F5F3FF', stroke: '#7C3AED' },
    ...plan.parts.map((p, i) => ({
      op: 'create',
      key: `s${i}`,
      type: p.kind === 'sticky' ? 'sticky' : 'text',
      x: p.x,
      y: p.y,
      w: p.w,
      h: p.h,
      text: p.text,
      parentKey: 'sf',
      ...(p.kind === 'sticky' ? { fill: p.fill } : { fontSize: p.fontSize, align: 'left', ...(p.color ? { color: p.color } : {}) }),
    })),
  ];
}
