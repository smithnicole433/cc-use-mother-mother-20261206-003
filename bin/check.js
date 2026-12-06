import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sections = ['bin', 'desk', 'model', 'radio', 'state', 'tests'];
const files = sections.flatMap(section => readdirSync(root + '/' + section)
  .filter(entry => entry.endsWith('.js')).sort().map(entry => section + '/' + entry));
for (const path of files) {
  const result = spawnSync(process.execPath, ['--check', path], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
process.stdout.write(files.length + ' JavaScript files passed syntax verification\n');
