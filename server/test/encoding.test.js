// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A file that was read in the wrong encoding and saved again turns every special character (a middle dot, a
// dash, a tick, an arrow) into two or three junk ones ("Â·", "â€“", "âœ“"). It shows on the page as garbage.
// This catches that before it ships. The patterns are the UTF-8 start bytes of the usual characters, as they
// look when read as Windows-1252.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['node_modules', '.git', 'vendor']);
const EXT = new Set(['.html', '.js', '.css', '.mjs']);
const JUNK = /[ÂÃ][\u0080-¿–—‘-„†-•…‰‹›€™ŒœŠšŸŽžƒˆ˜]|â[€œ†‡ˆ‰Š‹ŒŽ‘-„•–—˜™›œžŸ]|ðŸ/;

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (EXT.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

test('no page or script has garbled special characters', () => {
  const bad = [];
  for (const f of files(ROOT)) {
    // This very file spells the junk out on purpose.
    if (f.endsWith('encoding.test.js')) continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => { if (JUNK.test(line)) bad.push(`${path.relative(ROOT, f)}:${i + 1}`); });
  }
  assert.deepEqual(bad.slice(0, 10), [], 'garbled characters (a file was saved in the wrong encoding)');
});
