#!/usr/bin/env node
'use strict';

// The folder tree is built without a collator per comparison and without normalizing the same path
// over and over, and gives exactly the forest it gave before (fixtures/folder-forest-cases.json holds
// varied inputs and the output of the earlier code for each).

const assert = require('assert');
const { buildFolderForest } = require('../src/core/folder-tree-lib');
const { cases } = require('./fixtures/folder-forest-cases.json');

function test(name, fn) {
  try {
    fn();
    console.log(`ok ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err.message);
    process.exitCode = 1;
  }
}

for (const c of cases) {
  test(`same forest as before: ${c.what}`, () => {
    assert.strictEqual(JSON.stringify(buildFolderForest(c.filePaths, c.options)), JSON.stringify(c.forest));
  });
}

test('the same forest when built again (nothing kept from the last build changes it)', () => {
  for (const c of [...cases].reverse()) assert.strictEqual(JSON.stringify(buildFolderForest(c.filePaths, c.options)), JSON.stringify(c.forest));
});

test('sorting the folders does not call localeCompare (it makes a collator on every call)', () => {
  const original = String.prototype.localeCompare;
  let calls = 0;
  String.prototype.localeCompare = function (...args) {
    calls += 1;
    return original.apply(this, args);
  };
  try {
    buildFolderForest(cases[0].filePaths, cases[0].options);
  } finally {
    String.prototype.localeCompare = original;
  }
  assert.strictEqual(calls, 0);
});
