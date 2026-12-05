import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../renderer/src/App';
import '../renderer/src/styles.css';
import './mobile.css';

export function render(): void {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
