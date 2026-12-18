import React, { useEffect, useState } from 'react';
import { App } from './App.jsx';
import { Brand } from './icons.jsx';
import { request } from './api.js';

// The workspace is local-only. A slow service must not hold the UI hostage:
// after this deadline the shell opens with conservative capability defaults.
const ENTRY_TIMEOUT_MS = 2500;

export function Root() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ENTRY_TIMEOUT_MS);
    request('/api/capabilities', { signal: controller.signal })
      .catch(() => {})
      .finally(() => { clearTimeout(timer);setReady(true); });
    return () => { clearTimeout(timer); controller.abort(); };
  }, []);

  if (!ready) {
    return <div className="login-splash" role="status" aria-live="polite">
      <Brand/>
      <strong>Cytisus</strong>
      <span>正在进入工作区…</span>
    </div>;
  }

  return <App/>;
}
