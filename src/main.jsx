import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { isNativeDesktop, loadDevicesSecure } from './core/store.js';
import './styles/tokens.css';
import './styles/app.css';

async function boot() {
  let seedDevices = [];
  if (isNativeDesktop()) {
    try {
      seedDevices = await Promise.race([
        loadDevicesSecure(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 600)),
      ]);
    } catch (err) {
      console.warn('Could not hydrate devices from secure store, falling back to stable default:', err);
      seedDevices = [];
    }
  }
  const rootEl = document.getElementById('root');
  if (rootEl) {
    createRoot(rootEl).render(
      <StrictMode>
        <App seedDevices={seedDevices} />
      </StrictMode>,
    );
  }
}

boot();

