import { ProviderError } from './errors.js';

/**
 * Deterministic stand-in for the AI provider. It exists ONLY for automated tests: the constructor (and the provider factory)
 * refuse to build it unless NODE_ENV=test, so a running product can never answer with canned results. Nothing here ever
 * touches the network.
 *
 * Behaviour is a pure function of the prompt, plus a few markers tests put into the text to provoke failures:
 *   [[rate-limit:N]]   fail the first N calls for this prompt with HTTP 429 (retry-after 20 ms)
 *   [[server-error:N]] fail the first N calls with a 503
 *   [[bad-json]]       answer with something that is not valid structured output
 *   [[invalid-output]] answer with a structure that is valid JSON but refers to things that do not exist
 *   [[slow:MS]]        wait MS milliseconds before answering (aborts if the job is canceled)
 *   [[timeout]]        behave as a timeout
 */
export class TestProvider {
  constructor({ env = process.env.NODE_ENV } = {}) {
    if (env !== 'test') throw new Error('The test provider is only available when NODE_ENV=test');
    this.name = 'test';
    this.model = 'test-model';
    this.calls = [];
    this._counters = new Map();
  }

  _failuresLeft(user, marker) {
    const m = new RegExp(`\\[\\[${marker}:(\\d+)\\]\\]`).exec(user);
    if (!m) return false;
    const id = `${marker}:${user}`;
    const used = this._counters.get(id) ?? 0;
    this._counters.set(id, used + 1);
    return used < Number(m[1]);
  }

  async generate({ system, user, schema, signal }) {
    this.calls.push({ at: Date.now(), user });
    const slow = /\[\[slow:(\d+)\]\]/.exec(user);
    if (slow) await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, Number(slow[1]));
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new ProviderError('network', 'The request was canceled'));
      });
    });
    if (user.includes('[[timeout]]')) throw new ProviderError('timeout', 'The AI provider did not answer in time');
    if (this._failuresLeft(user, 'rate-limit')) throw new ProviderError('rate_limited', 'The AI provider rate limit was reached', { status: 429, retryAfterMs: 20 });
    if (this._failuresLeft(user, 'server-error')) throw new ProviderError('server', 'The AI provider had a server error (503)', { status: 503 });
    if (user.includes('[[bad-json]]')) throw new ProviderError('invalid', 'The model did not return valid JSON', { status: 200 });

    const task = schema?.properties?.clusters ? 'cluster' : schema?.properties?.nodes ? 'diagram' : 'summary';
    const data = task === 'cluster' ? this._cluster(user) : task === 'diagram' ? this._diagram(user) : this._summary(user);
    const usage = { promptTokens: Math.ceil((system.length + user.length) / 4), outputTokens: Math.ceil(JSON.stringify(data).length / 4) };
    return { data, usage, status: 200, latencyMs: 1 };
  }

  _cluster(user) {
    const notes = [...user.matchAll(/^\{"id":"([^"]+)","text":"((?:[^"\\]|\\.)*)"\}$/gm)].map((m) => ({ id: m[1], text: JSON.parse(`"${m[2]}"`) }));
    const rules = [
      ['Backend and reliability', /api|database|query|queries|server|login|error|slow|bug|crash|latency|cache|backend|auth/i],
      ['User experience', /button|colou?r|navigation|mobile|design|ui\b|ux|layout|font|logo|screen/i],
      ['New features', /payment|chatbot|integration|feature|add |support|export|notification/i],
    ];
    const groups = new Map();
    for (const n of notes) {
      const rule = rules.find(([, re]) => re.test(n.text));
      const label = rule ? rule[0] : 'Other';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(n.id);
    }
    const clusters = [...groups].map(([label, noteIds]) => ({ label, noteIds }));
    if (user.includes('[[invalid-output]]')) clusters[0].noteIds.push('note-that-does-not-exist');
    return { clusters };
  }

  _diagram(user) {
    const request = /<user_request>\n([\s\S]*?)\n<\/user_request>/.exec(user)?.[1] ?? '';
    const lower = request.toLowerCase();
    let data;
    if (/url shortener/.test(lower)) {
      data = {
        nodes: [
          { key: 'client', label: 'Client', type: 'ellipse' },
          { key: 'api', label: 'API Service', type: 'rect' },
          { key: 'cache', label: 'Cache', type: 'rect' },
          { key: 'db', label: 'Database', type: 'ellipse' },
        ],
        edges: [
          { from: 'client', to: 'api', label: 'shorten / resolve' },
          { from: 'api', to: 'cache' },
          { from: 'cache', to: 'db', label: 'on miss' },
          { from: 'api', to: 'db' },
        ],
      };
    } else if (/e-?commerce/.test(lower)) {
      data = {
        nodes: [
          { key: 'web', label: 'Web storefront', type: 'rect' },
          { key: 'gateway', label: 'API Gateway', type: 'rect' },
          { key: 'catalog', label: 'Catalog Service', type: 'rect' },
          { key: 'orders', label: 'Order Service', type: 'rect' },
          { key: 'payments', label: 'Payment Service', type: 'rect' },
          { key: 'db', label: 'Orders DB', type: 'ellipse' },
        ],
        edges: [
          { from: 'web', to: 'gateway' },
          { from: 'gateway', to: 'catalog' },
          { from: 'gateway', to: 'orders' },
          { from: 'orders', to: 'payments' },
          { from: 'orders', to: 'db' },
        ],
      };
    } else {
      data = {
        nodes: [
          { key: 'start', label: 'Start', type: 'ellipse' },
          { key: 'main', label: request.slice(0, 40) || 'Main step', type: 'rect' },
          { key: 'finish', label: 'Done', type: 'ellipse' },
        ],
        edges: [
          { from: 'start', to: 'main' },
          { from: 'main', to: 'finish' },
        ],
      };
    }
    if (user.includes('[[invalid-edge]]')) data.edges.push({ from: 'client', to: 'ghost' });
    return data;
  }

  _summary(user) {
    const body = /<board_data>\n([\s\S]*?)\n<\/board_data>/.exec(user)?.[1] ?? '';
    const items = body.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.replace(/^- (note|text|shape): /, '').replace(/^- /, ''));
    const pick = (re) => items.filter((t) => re.test(t));
    const decisions = pick(/\b(decided|decision|agreed)\b/i);
    const actions = pick(/\b(todo|action|will|needs? to|must)\b/i);
    const questions = pick(/\?\s*$/);
    const rest = items.filter((t) => !decisions.includes(t) && !actions.includes(t) && !questions.includes(t));
    const owner = (t) => /\b(?:owner|assigned to)\s+([A-Z][a-z]+)\b/.exec(t)?.[1] ?? null;
    return {
      summary: `The board contains ${items.length} items covering ${rest.slice(0, 2).join(' and ') || 'planning notes'}.`,
      keyPoints: rest.slice(0, 5),
      decisions,
      actionItems: actions.map((t) => ({ task: t, owner: owner(t), deadline: null })),
      openQuestions: questions,
    };
  }
}
