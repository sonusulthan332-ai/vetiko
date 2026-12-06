// Starts the in-browser test database and routes the app's Supabase calls to it.
import { PGlite } from './pglite/index.js';
import { createBackend } from './backend.js';
import sql from './sql.js';

// Saved on the device (IndexedDB) so bookings and logins survive closing the app.
// The name changes with every build so a new version starts with a fresh database.
const dataDir = 'idb://vetiko-202612061259';
const ready = createBackend({ PGlite, sql, dataDir }).catch((e) => {
  console.error('Preview database failed to start', e);
  throw e;
});
window.__VETTI_PREVIEW_FETCH__ = async (input, init) => (await ready)(input, init);
