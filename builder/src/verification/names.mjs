import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const decider = fileURLToPath(new URL('../../../mapping/deciders.py',import.meta.url));

export function decideNames(evidence, mode) {
  return new Promise((resolve,reject) => {
    const child = spawn('python3',['-B',decider,'names'],{stdio:['pipe','pipe','ignore']});
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk => { stdout += chunk; });
    child.on('error',reject);
    child.stdin.on('error',reject);
    child.on('close',code => {
      if (code) return reject(Error('Naming decider failed'));
      try { resolve(JSON.parse(stdout)); } catch { reject(Error('Naming decider returned invalid JSON')); }
    });
    child.stdin.end(JSON.stringify({evidence,mode,cache_dir:join(homedir(),'.cache','dadi','names')}));
  });
}
