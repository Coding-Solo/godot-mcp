import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runHorrd, verifyGlb } from '../build/horrd.js';

const item = { id: 'fern', title: 'Fern', provider: 'horrd', kind: 'Model', license: 'CC0-1.0' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** Small GLB fixture with a JSON chunk only. */
function glb(json) {
  const doc = Buffer.from(JSON.stringify(json));
  const bytes = Buffer.alloc(20 + Math.ceil(doc.length / 4) * 4, 32);
  bytes.write('glTF');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(bytes.length - 20, 12);
  bytes.write('JSON', 16);
  doc.copy(bytes, 20);
  return bytes;
}

test('search isolates first-party CC0 GLBs and encodes the query', async t => {
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(new URL(url).searchParams.get('q'), 'fern & pot');
    const good = { ...item, files: ['GLB'] };
    return Response.json({ items: [good, { ...good, license: 'CC-BY' }, { ...good, provider: 'other' }] });
  });
  const results = await runHorrd('search_horrd_models', { query: 'fern & pot' });
  assert.deepEqual(results.map(x => x.id), ['fern']);
});

test('rejects traversal and quota errors', async t => {
  await assert.rejects(runHorrd('import_horrd_model', { id: '../evil' }), /Invalid model/);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  await assert.rejects(runHorrd('search_horrd_models', { query: 'fern' }), /quota/);
});

test('rejects external references and invalid checksums', () => {
  const bytes = glb({ images: [{ uri: '../image.png' }] });
  assert.throws(() => verifyGlb(bytes, hash(bytes)), /self-contained/);
  assert.throws(() => verifyGlb(bytes, 'bad'), /checksum/);
});

test('only creates a verified model in an existing project, never replaces files', async t => {
  const projectPath = await mkdtemp(join(tmpdir(), 'godot-mcp-'));
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const load = () => runHorrd('import_horrd_model', { projectPath, id: item.id });
  await assert.rejects(load(), /project.godot/);
  await writeFile(join(projectPath, 'project.godot'), '');
  const bytes = glb({ asset: { version: '2.0' } });
  const file = { bytes: bytes.length, url: 'https://example.org/bad', sha256: hash(bytes) };
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('.glb') ? new Response(bytes)
    : Response.json({ ...item, files: { GLB: file } }));
  await assert.rejects(load(), /unexpected/);
  file.url = 'https://horrd.com/assets/files/fern-model.glb';
  assert.equal((await load()).resource, 'res://horrd-fern.glb');
  await assert.rejects(load(), /already exists/);
  assert.deepEqual(await readFile(join(projectPath, 'horrd-fern.glb')), bytes);
  assert.deepEqual((await readdir(projectPath)).sort(), ['horrd-fern.glb', 'project.godot']);
});

test('MCP hides and rejects Horrd by default and exposes both tools on opt-in', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  for (const enabled of ['0', '1']) {
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
    // The launcher only needs an executable answering --version for this offline test.
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['build/index.js'],
      env: { GODOT_PATH: process.execPath, GODOT_MCP_HORRD: enabled },
    });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map(t => t.name).filter(n => n.includes('horrd'));
      assert.deepEqual(names, enabled === '1' ? ['search_horrd_models', 'import_horrd_model'] : []);
      const response = await client.callTool({ name: 'search_horrd_models', arguments: { query: '' } });
      assert.match(response.content[0].text, enabled === '1' ? /Invalid query/ : /disabled/);
    } finally {
      await client.close();
    }
  }
});
