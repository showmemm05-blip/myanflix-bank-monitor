const { spawn } = require('node:child_process');
const { watch } = require('node:fs');
const path = require('node:path');
const electron = require('electron');

const directory = path.resolve(__dirname, '..');
const appFiles = /\.(?:[cm]?js|json|css|html)$/i;
let child;
let restartTimer;
let shutdownTimer;
let restarting = false;
let stopping = false;

function startElectron() {
  child = spawn(electron, [directory, ...process.argv.slice(2)], { cwd: directory, stdio: 'inherit' });
  child.once('error', error => console.error(`Could not start Bank Monitor: ${error.message}`));
  child.once('close', () => {
    clearTimeout(shutdownTimer);
    shutdownTimer = undefined;
    child = undefined;
    if (stopping) return;
    if (restarting) {
      restarting = false;
      if (!restartTimer) startElectron();
      return;
    }
    console.log('Bank Monitor closed. Watching for the next save.');
  });
}

function stopElectron() {
  if (!child || shutdownTimer) return;
  const current = child;
  current.kill('SIGTERM');
  shutdownTimer = setTimeout(() => current.kill('SIGKILL'), 4000);
  shutdownTimer.unref();
}

const watcher = watch(path.join(directory, 'app'), { recursive: true }, (_event, filename) => {
  if (stopping || (filename && !appFiles.test(filename))) return;
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    if (!child) {
      startElectron();
      return;
    }
    if (!restarting) console.log('App files changed. Restarting Bank Monitor.');
    restarting = true;
    stopElectron();
  }, 250);
});

function stop() {
  if (stopping) return;
  stopping = true;
  watcher.close();
  clearTimeout(restartTimer);
  stopElectron();
}

watcher.on('error', error => {
  console.error(`Could not watch Bank Monitor files: ${error.message}`);
  process.exitCode = 1;
  stop();
});
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

console.log('Watching Bank Monitor app files. Press Ctrl+C to stop.');
startElectron();
