const fs = require('fs');
const f = fs.readdirSync('backups').filter(x => x.startsWith('legacy-') && x.endsWith('.json')).sort().pop();
const d = JSON.parse(fs.readFileSync('backups/' + f, 'utf8'));
const m = {};
for (const s of d.sessions) (m[s.id] ??= []).push(s);
for (const [id, l] of Object.entries(m)) {
  if (l.length > 1) {
    console.log('\n=== ' + id + ' (' + l.length + ' baris)');
    l.forEach((x, i) => console.log(i + 1, JSON.stringify(x)));
  }
}