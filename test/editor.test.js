import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { loadTargets, editorTools, commandFor, readUpload } from '../editor.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fake = `node ${join(root, 'test', 'fake-drush.js')}`;
const dir = mkdtempSync(join(tmpdir(), 'mcp-editor-'));
const file = (name, content) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
const targetsFile = file('targets.json', JSON.stringify({
  staging: { drush: fake, uri: 'https://staging.example.com', files: [join(dir, 'site')] },
  production: { drush: fake, uri: 'https://www.example.com' },
}));

mkdirSync(join(dir, 'site'));

async function connect(env) {
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'drupal-mcp.js')],
    env: { PATH: process.env.PATH, HOME: dir, ...env },
    stderr: 'ignore',
  });
  await client.connect(transport);
  return client;
}

test('a target that could become a shell or ssh option is refused', () => {
  for (const bad of [
    { drush: 'drush', uri: 'https://a.com; rm -rf /' },
    { drush: 'drush', uri: 'https://a.com', ssh: '-oProxyCommand=x' },
    { uri: 'https://a.com' },
  ]) {
    assert.throws(() => loadTargets(file('bad.json', JSON.stringify({ x: bad }))), /x/);
  }
  assert.equal(loadTargets(join(dir, 'missing.json')), null);
});

test('the remote command holds only what the targets file says', () => {
  const [command, args] = commandFor({ ssh: 'me@host', drush: '~/site/vendor/bin/drush', uri: 'https://a.com' });
  assert.equal(command, 'ssh');
  assert.deepEqual(args.slice(-2), ['me@host', '~/site/vendor/bin/drush --uri=https://a.com mcp:editor']);
});

test('every editor tool names its target', () => {
  for (const tool of editorTools(['staging', 'production'])) {
    assert.ok(tool.inputSchema.required.includes('target'), tool.name);
    assert.deepEqual(tool.inputSchema.properties.target.enum, ['staging', 'production']);
    assert.ok(tool.annotations, tool.name);
  }
});

test('a file is sent only from the folders the target lists', () => {
  const site = [join(dir, 'site')];
  assert.equal(readUpload(file('site/a.png', 'png'), site).filename, 'a.png');
  assert.throws(() => readUpload(join(site[0], 'a.png'), undefined), /"files"/);
  assert.throws(() => readUpload(file('outside.png', 'x'), site), /not in a listed folder/);
  assert.throws(() => readUpload('a.png', site), /absolute/);
  assert.throws(() => readUpload(file('site/notes.txt', 'x'), site), /type/);
  mkdirSync(join(dir, 'site', '.cache'));
  writeFileSync(join(dir, 'site', '.cache', 'k.png'), 'x');
  assert.throws(() => readUpload(join(dir, 'site', '.cache', 'k.png'), site), /hidden/);
  symlinkSync(join(dir, 'outside.png'), join(dir, 'site', 'link.png'));
  assert.throws(() => readUpload(join(dir, 'site', 'link.png'), site), /not in a listed folder/);
  assert.throws(() => loadTargets(file('bad.json', JSON.stringify({ x: { drush: 'd', uri: 'https://a.com', files: ['photos'] } }))), /files/);
});

test('with a targets file the server offers the editor tools and not the JSON:API writes', async () => {
  const client = await connect({ DRUPAL_TARGETS_FILE: targetsFile });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('drupal_save'));
  assert.ok(!names.includes('drupal_create_node'));
  assert.ok(!names.includes('drupal_query_jsonapi'), 'no JSON:API settings, no JSON:API tool');

  const sent = await client.callTool({ name: 'drupal_save', arguments: { target: 'staging', type: 'article', title: 'Hi "there" $(x)', images: { field_image: { path: file('site/p.png', 'bytes'), alt: 'p' } } } });
  const { argv, request } = JSON.parse(sent.content[0].text);
  assert.deepEqual(argv, ['--uri=https://staging.example.com', 'mcp:editor']);
  assert.equal(request.action, 'save');
  assert.equal(request.args.title, 'Hi "there" $(x)');
  assert.equal(request.args.target, undefined);
  assert.equal(Buffer.from(request.args.images.field_image.data, 'base64').toString(), 'bytes');

  const refused = await client.callTool({ name: 'drupal_save', arguments: { target: 'staging', title: 'refuse' } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /field_summary: required/);

  const crashed = await client.callTool({ name: 'drupal_save', arguments: { target: 'staging', title: 'crash' } });
  assert.equal(crashed.isError, true);
  assert.match(crashed.content[0].text, /may have been applied/);

  const reading = await client.callTool({ name: 'drupal_find', arguments: { target: 'staging', images: { a: { path: file('site/q.png', 'secret') } } } });
  assert.ok(!reading.content[0].text.includes(Buffer.from('secret').toString('base64')), 'a read tool reads no file');

  const unknown = await client.callTool({ name: 'drupal_get', arguments: { target: 'elsewhere', id: 1 } });
  assert.equal(unknown.isError, true);
  await client.close();
});

test('without a targets file nothing changes', async () => {
  const client = await connect({ DRUPAL_BASE_URL: 'https://a.example.com', DRUPAL_USER: 'u', DRUPAL_PASSWORD: 'p' });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('drupal_create_node'));
  assert.ok(!names.includes('drupal_save'));
  await client.close();
});

test('the README and the skill name exactly the tools the server has', async () => {
  const both = await connect({ DRUPAL_BASE_URL: 'https://a.example.com', DRUPAL_USER: 'u', DRUPAL_PASSWORD: 'p' });
  const jsonapi = (await both.listTools()).tools.map((t) => t.name);
  await both.close();
  const all = new Set([...jsonapi, ...editorTools(['x']).map((t) => t.name)]);
  for (const doc of ['README.md', 'skills/drupal-api/SKILL.md']) {
    // "drupal_list_*" is a family, not a name.
    const named = new Set(readFileSync(join(root, doc), 'utf8').match(/\bdrupal_[a-z_]+\b/g).filter((n) => !n.endsWith('_')));
    assert.deepEqual([...all].filter((n) => !named.has(n)), [], `${doc} misses tools`);
    assert.deepEqual([...named].filter((n) => !all.has(n)), [], `${doc} names tools that do not exist`);
  }
});
