'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const roots = ['api', 'lib'];
const files = [];

function collect(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(fullPath);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }
}

for (const directory of roots) collect(path.join(root, directory));

const rootFiles = fs.readdirSync(root, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
  .map(entry => path.join(root, entry.name));
files.push(...rootFiles);

let failed = false;\n\nconst htmlPath = path.join(root, 'index.html');
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const inlineScripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)];
  inlineScripts.forEach((match, index) => {
    if (match[1].trim()) {
      try {
        new vm.Script(match[1], { filename: 'index.html:inline-script-' + (index + 1) });
        process.stdout.write('PASS index.html inline script ' + (index + 1) + '\\n');
      } catch (error) {
        failed = true;
        process.stderr.write('FAIL index.html inline script ' + (index + 1) + ': ' + error.message + '\\n');
      }
    }
  });
}

let failed = false;
for (const file of files.sort()) {
  try {
    new vm.Script(fs.readFileSync(file, 'utf8'), { filename: path.relative(root, file) });
    process.stdout.write('PASS ' + path.relative(root, file) + '\n');
  } catch (error) {
    failed = true;
    process.stderr.write('FAIL ' + path.relative(root, file) + ': ' + error.message + '\n');
  }
}

if (failed) process.exitCode = 1;
else process.stdout.write('\nChecked ' + files.length + ' JavaScript files successfully.\n');
