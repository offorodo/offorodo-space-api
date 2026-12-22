// Runs spike.mjs against the in-memory mock. Verifies the SCRIPT, not Telegram.
import { startMock } from './mock-telegram.mjs'; import { spawn } from 'node:child_process';
const m = await startMock({ rateLimitAfter: 7 });
const child = spawn('node', ['spike.mjs', '--big', '--rate=20', '--out=selftest-report.json'], { env: { ...process.env, BOT_TOKEN: 'TEST:TOKEN', CHAT_ID: '-1001', TG_API_BASE: m.base } });
let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
const timer = setTimeout(() => { child.kill(); console.log(out); console.error('SELFTEST TIMEOUT'); process.exit(3); }, 120000);
child.on('exit', code => { clearTimeout(timer); console.log(out); m.close(); process.exit(code); });