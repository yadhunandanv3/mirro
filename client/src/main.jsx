import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import RootErrorBoundary from './components/RootErrorBoundary.jsx';
import { installSocketCounter } from './e2e/helpers.js';
import { restoreSession } from './lib/api.js';
import { boardIdOfPath } from './lib/boardPrefetch.js';
import { initSession } from './lib/evalBootstrap.js';
import { startEarlySocket } from './realtime/earlySocket.js';
import { useAuthStore } from './stores/authStore.js';
import './index.css';

// Ask the server whether the HttpOnly refresh cookie still maps to a live session. Until this settles the
// router shows a "restoring your session" spinner, so a reload never flashes the login page for signed-in users.
installSocketCounter();
// A board address needs the canvas code: start loading it now, in parallel with sign-in and the board request, instead of after them.
if (/^\/boards?\//.test(window.location.pathname)) void import('./components/board/BoardWorkspace.jsx');
// When the address is a board, the realtime connection starts as soon as the sign-in is known (it is adopted by the board's provider later).
const boardAtStart = boardIdOfPath(window.location.pathname);
initSession(restoreSession).then((ok) => {
  const token = useAuthStore.getState().accessToken;
  if (ok && boardAtStart && token) startEarlySocket({ boardId: boardAtStart, token });
}).catch(() => {});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <RootErrorBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </RootErrorBoundary>
  </StrictMode>,
);
