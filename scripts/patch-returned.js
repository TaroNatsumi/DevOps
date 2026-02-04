const fs = require('fs');
const path = require('path');
const file = path.join(__dirname, '..', 'server.js');
let text = fs.readFileSync(file, 'utf8');
if (!text.includes('function addColumnIfMissing')) {
  const idx = text.indexOf('function seedDb()');
  if (idx === -1) {
    console.error('seedDb not found');
    process.exit(1);
  }
  const insert = `function addColumnIfMissing(tableName, columnName, columnType) {\n  const columns = db.prepare(\`PRAGMA table_info(\${tableName})\`).all();\n  const exists = columns.some((col) => col.name === columnName);\n  if (!exists) {\n    db.prepare(\`ALTER TABLE \${tableName} ADD COLUMN \${columnName} \${columnType}\`).run();\n  }\n}\n\n`;
  text = text.slice(0, idx) + insert + text.slice(idx);
}
if (!text.includes('addColumnIfMissing("requests", "returned_at"')) {
  const needle = '  `);\n';
  const pos = text.indexOf(needle);
  if (pos !== -1) {
    const insertPos = pos + needle.length;
    text = text.slice(0, insertPos) + '\n  addColumnIfMissing("requests", "returned_at", "TEXT");\n' + text.slice(insertPos);
  }
}
fs.writeFileSync(file, text, 'utf8');
console.log('patched server.js');
