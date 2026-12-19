import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Poem } from './Poem';

const root = createRoot(document.getElementById('root')!);

async function enter() {
  const { default: App } = await import('./App');
  document.title = '德州扑克 · 局域网对局';
  root.render(<StrictMode><App /></StrictMode>);
}

root.render(
  <StrictMode>
    <Poem onEnter={enter} />
  </StrictMode>,
);
