// Public, non-secret settings only. Anything starting with VITE_ is visible to every visitor.
//
// Development: the API and the realtime service are on localhost (the defaults below).
// Production build WITHOUT these variables: the page talks to the origin that served it (same-origin hosting, for example the API serving
// the built client with CLIENT_DIST_DIR) and to wss://<that host>/ws. Set VITE_API_URL and VITE_WS_URL when the services live elsewhere.
const prodSameOrigin = import.meta.env.PROD && typeof window !== 'undefined';
const here = prodSameOrigin ? window.location : null;
const defaultApi = here ? here.origin : 'http://localhost:5000';
const defaultWs = here ? `${here.protocol === 'https:' ? 'wss:' : 'ws:'}//${here.host}/ws` : 'ws://localhost:5001/ws';

export const API_URL = (import.meta.env.VITE_API_URL || defaultApi).replace(/\/+$/, '');
export const WS_URL = import.meta.env.VITE_WS_URL || defaultWs;
