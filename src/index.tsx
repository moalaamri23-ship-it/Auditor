import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { useStore } from './store/useStore';
import { listenForShellSettings } from './services/ShellSettings';
import { initPersistence, onRestored } from './services/storage/Persistence';
import { startBackupBridge } from './services/storage/BackupBridge';
import { ensureCatalogLoaded } from './services/FailureCatalogService';
import { isDBReady } from './services/DuckDBService';

const root = ReactDOM.createRoot(document.getElementById('root')!);

// Saved state lives in IndexedDB and loads asynchronously: show a loading state first.
root.render(
  <div className="h-screen flex items-center justify-center bg-slate-50 font-sans text-sm text-slate-500">
    Loading saved audits…
  </div>
);

initPersistence().then(() => {
  // Inside Reliability Shell, the flow URL entered there replaces this app's own.
  // Registered after saved settings load, so loading cannot overwrite it.
  listenForShellSettings(({ aiRouterUrl }) => {
    if (aiRouterUrl) useStore.getState().updateAIConfig({ aiRouterUrl });
  });

  // A restored failure catalog must reach the Database engine too.
  onRestored((written) => {
    if (written.some((r) => r.store === 'catalog') && isDBReady()) ensureCatalogLoaded().catch(() => {});
  });

  startBackupBridge();

  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
