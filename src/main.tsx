import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './ui/App';
import './ui/styles.css';
import { startTrail } from './state/trail';
import { startReportKeys } from './ui/reportKeys';

startTrail();
startReportKeys();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
