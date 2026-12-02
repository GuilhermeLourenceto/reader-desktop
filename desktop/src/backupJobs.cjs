const { Worker } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

let activeJobs = 0;
function isBackupJobActive() { return activeJobs > 0; }

const exportDestinations = new Set();

// V8's old-generation ceiling is not a memory reservation. Scale it with
// the machine rather than forcing a 1 GiB worker on every large library.
function backupHeapMiB(total = os.totalmem(), constrained = process.constrainedMemory?.() || 0) {
  const bytes = constrained > 0 ? Math.min(total, constrained) : total;
  return Math.max(512, Math.min(4096, Math.floor(bytes / (4 * 1024 * 1024))));
}

function destinationKey(filename) {
  const absolute = path.resolve(filename);
  const canonical = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function backupJob(input) {
  return new Promise((resolve, reject) => {
    const destination = input.action === 'export' ? destinationKey(input.filename) : null;
    if (destination && exportDestinations.has(destination)) {
      reject(new Error('Exportação anterior ainda está em andamento'));
      return;
    }
    const worker = new Worker(path.join(__dirname, 'backup-worker.cjs'), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: backupHeapMiB() },
    });
    activeJobs++;
    if (destination) exportDestinations.add(destination);
    worker.once('exit', () => {
      activeJobs--;
      if (destination) exportDestinations.delete(destination);
    });
    let settled = false, timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        void worker.terminate();
        reject(error);
      } else resolve(value);
    };
    // No total duration cap. Slow network volumes may have long single
    // operations (mount latency, central directory, OS writeback). The
    // timeout measures inactivity, not archive size or total duration.
    const watchdog = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(
        'Backup sem progresso por dez minutos. Os dados atuais foram mantidos.',
      )), 600000);
    };
    watchdog();
    worker.on('message', value => {
      if (value.progress === true) {
        if (!settled) watchdog();
        return;
      }
      value.ok
        ? finish(null, value.restored ?? value.result)
        : finish(new Error(value.message));
    });
    worker.on('error', error => finish(error));
    worker.on('exit', code => {
      if (!settled) finish(new Error(
        'O processamento do backup foi interrompido (' + code + ').',
      ));
    });
  });
}
module.exports = { backupJob, isBackupJobActive, backupHeapMiB };
