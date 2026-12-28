'use strict';

// Compares the line, branch and function coverage of two lcov files (Node's lcov reporter).
// Usage: node coverage-compare.js <pr.lcov> [base.lcov]
// With one file, it prints the coverage and exits 0. With two, it fails (exit 1) when any
// metric is more than MAX_DROP percentage points lower in the PR than in the base.

const fs = require('node:fs');

const MAX_DROP = 0.1;
// Absorbs floating-point error so that a drop of exactly MAX_DROP passes.
const EPSILON = 1e-9;

const METRICS = [
  { name: 'lines', hit: 'LH', found: 'LF' },
  { name: 'branches', hit: 'BRH', found: 'BRF' },
  { name: 'functions', hit: 'FNH', found: 'FNF' },
];

function fail(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

function readCoverage(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    fail(`No ${label} coverage: cannot read ${file}`);
  }
  const totals = {};
  for (const line of text.split('\n')) {
    const match = /^(LH|LF|BRH|BRF|FNH|FNF):(\d+)$/.exec(line.trim());
    if (match) totals[match[1]] = (totals[match[1]] || 0) + Number(match[2]);
  }
  if (!totals.LF) fail(`No ${label} coverage: ${file} has no measured lines`);
  const percents = {};
  for (const { name, hit, found } of METRICS) {
    percents[name] = totals[found] ? (100 * (totals[hit] || 0)) / totals[found] : 100;
  }
  return percents;
}

function pad(value, width) {
  return String(value).padStart(width);
}

const [prFile, baseFile] = process.argv.slice(2);
if (!prFile) fail('Usage: node coverage-compare.js <pr.lcov> [base.lcov]');

const pr = readCoverage(prFile, 'PR');

if (!baseFile) {
  console.log('Coverage (%), no base to compare with');
  console.log(`${'metric'.padEnd(10)}${pad('value', 8)}`);
  for (const { name } of METRICS) console.log(`${name.padEnd(10)}${pad(pr[name].toFixed(2), 8)}`);
  process.exit(0);
}

const base = readCoverage(baseFile, 'base');
const drops = [];
console.log(`Coverage (%), PR vs base; fails when a metric drops by more than ${MAX_DROP} points`);
console.log(`${'metric'.padEnd(10)}${pad('base', 8)}${pad('PR', 8)}${pad('diff', 8)}  result`);
for (const { name } of METRICS) {
  const diff = pr[name] - base[name];
  const dropped = -diff - MAX_DROP > EPSILON;
  if (dropped) drops.push({ name, diff });
  const sign = diff >= 0 ? '+' : '-';
  console.log(
    `${name.padEnd(10)}${pad(base[name].toFixed(2), 8)}${pad(pr[name].toFixed(2), 8)}` +
      `${pad(sign + Math.abs(diff).toFixed(2), 8)}  ${dropped ? 'DROP' : 'ok'}`
  );
}

for (const { name, diff } of drops) {
  console.log(
    `::error::${name} coverage dropped from ${base[name].toFixed(2)}% to ${pr[name].toFixed(2)}% ` +
      `(${diff.toFixed(2)} points, more than ${MAX_DROP} allowed)`
  );
}
process.exit(drops.length ? 1 : 0);
