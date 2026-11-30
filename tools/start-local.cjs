const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const backend = path.resolve(__dirname, '../../myanflix-backend/.env');
if (!fs.existsSync(backend)) {
  console.error('MyanFlix backend .env was not found. Use npm start to connect from Settings.');
  process.exit(1);
}

const token = parseEnv(fs.readFileSync(backend, 'utf8')).BANK_EVENTS_TOKEN;
if (!token) {
  console.error('The local backend needs BANK_EVENTS_TOKEN before the monitor can connect.');
  process.exit(1);
}

const child = spawn(require('electron'), [path.resolve(__dirname, '..')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    BANK_MONITOR_API_URL: 'http://localhost:3001/api',
    BANK_MONITOR_TOKEN: token,
  },
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
