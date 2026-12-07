// Runs every Dustdraw test one after another, each with its own dev server and browser.
// Usage: node tools/tests/run-all.mjs [firstPort]     (uses firstPort .. firstPort+4, default 8815)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const tests = ['lobby', 'duel', 'fullmatch', 'simul', 'forfeit', 'bot', 'polish', 'jump', 'ladder', 'botplay'];
tests.push('perf');   // rendering budgets per quality level and the automatic quality mode
const port = +process.argv[2] || 8815;
const results = [];
for (let i = 0; i < tests.length; i++) {
  console.log('\n=== ' + tests[i] + ' ===');
  const code = await new Promise((done) => spawn(process.execPath, [here + tests[i] + '.mjs', String(port + (i % 5))], { stdio: 'inherit' }).on('exit', done));
  results.push([tests[i], code]);
}
console.log('\n=== summary ===');
for (const [name, code] of results) console.log((code === 0 ? 'PASS  ' : 'FAIL  ') + name);
process.exit(results.every(([, code]) => code === 0) ? 0 : 1);
