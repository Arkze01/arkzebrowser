// Runs on its own thread: fetches the ad and tracker lists and prepares them for main.js,
// because reading them takes long enough to freeze every window
const fs = require('fs');
const { workerData, parentPort } = require('worker_threads');
const { FiltersEngine } = require('@ghostery/adblocker');

// An error page must never be mistaken for a list
async function fetchList(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res;
}

(async () => {
  const engine = await FiltersEngine.fromPrebuiltAdsAndTracking(fetchList);
  // Swapped in whole, so a half-written file is never used
  const partial = workerData.file + '.new';
  fs.writeFileSync(partial, engine.serialize());
  fs.renameSync(partial, workerData.file);
  parentPort.postMessage('ready');
})();
