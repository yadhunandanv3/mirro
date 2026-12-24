import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootErrorBoundary from '../../client/src/components/RootErrorBoundary.jsx';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const load = async ({ prod, api = '', ws = '', page }) => {
  vi.resetModules();
  vi.stubEnv('PROD', prod);
  vi.stubEnv('VITE_API_URL', api);
  vi.stubEnv('VITE_WS_URL', ws);
  if (page) vi.stubGlobal('window', { location: new URL(page) });
  return import('../../client/src/lib/config.js');
};

describe('client URL configuration', () => {
  it('development keeps the localhost defaults', async () => {
    const c = await load({ prod: false });
    expect(c.API_URL).toBe('http://localhost:5000');
    expect(c.WS_URL).toBe('ws://localhost:5001/ws');
  });
  it('a production build without VITE_* variables talks to its own origin and wss on the same host (no localhost in production)', async () => {
    const c = await load({ prod: true, page: 'https://mirro.example.test/board/abc' });
    expect(c.API_URL).toBe('https://mirro.example.test');
    expect(c.WS_URL).toBe('wss://mirro.example.test/ws');
    expect(`${c.API_URL}${c.WS_URL}`).not.toContain('localhost');
  });
  it('plain http pages use ws, and explicit VITE_* values always win', async () => {
    expect((await load({ prod: true, page: 'http://127.0.0.1:8080/' })).WS_URL).toBe('ws://127.0.0.1:8080/ws');
    const c = await load({ prod: true, api: 'https://api.example.test/', ws: 'wss://rt.example.test/ws', page: 'https://app.example.test/' });
    expect(c.API_URL).toBe('https://api.example.test');
    expect(c.WS_URL).toBe('wss://rt.example.test/ws');
  });
});

describe('RootErrorBoundary', () => {
  it('turns a rendering failure into a plain page with a reload button and no error details', () => {
    expect(RootErrorBoundary.getDerivedStateFromError(new Error('secret internals'))).toEqual({ failed: true });
    class Failed extends RootErrorBoundary {
      state = { failed: true };
    }
    const html = renderToStaticMarkup(createElement(Failed, null, createElement('p', null, 'child')));
    expect(html).toContain('Something went wrong');
    expect(html).toContain('Reload the page');
    expect(html).not.toContain('child');
    expect(html).not.toContain('secret internals');
  });
  it('renders its children while nothing failed', () => {
    expect(renderToStaticMarkup(createElement(RootErrorBoundary, null, createElement('p', null, 'child')))).toContain('child');
  });
});
