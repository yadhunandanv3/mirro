import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import RootErrorBoundary from './components/RootErrorBoundary.jsx';
import { installSocketCounter } from './e2e/helpers.js';
import { restoreSession } from './lib/api.js';
import { initSession } from './lib/evalBootstrap.js';
import './index.css';

// Ask the server whether the HttpOnly refresh cookie still maps to a live session. Until this settles the
// router shows a "restoring your session" spinner, so a reload never flashes the login page for signed-in users.
installSocketCounter();
initSession(restoreSession);

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <RootErrorBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </RootErrorBoundary>
  </StrictMode>,
);
