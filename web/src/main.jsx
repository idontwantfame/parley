import React from 'react';
import { createRoot } from 'react-dom/client';
// The fonts ship with the build, so no visitor's browser asks another host.
import '@fontsource-variable/bricolage-grotesque/wght.css';
import '@fontsource-variable/jetbrains-mono/wght.css';
import '@fontsource-variable/manrope/wght.css';
import './index.css';
import App from './App.jsx';
import { ThemeProvider } from './ThemeContext.jsx';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </React.StrictMode>
);
