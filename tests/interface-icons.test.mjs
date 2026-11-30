import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import test from 'node:test';

test('shipped interface uses SVG artwork instead of emoji glyphs', async () => {
  const web = new URL('../web/', import.meta.url);
  const files = await readdir(web, {recursive: true});
  for (const file of files.filter(name => /\.(html|css|js|svg)$/.test(name))) {
    const source = await readFile(new URL(file, web), 'utf8');
    assert.doesNotMatch(source, /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u, file);
  }
});
