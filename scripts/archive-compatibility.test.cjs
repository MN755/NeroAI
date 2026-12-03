const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { test } = require('node:test');

const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'));
const gypRequire = createRequire(require.resolve('node-gyp/package.json'));
const builderTar = builderRequire('tar');
const legacyTar = gypRequire('tar');
const { extractArchive } = require('app-builder-lib/out/util/electronGet');

async function withFixture(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nero-archive-'));
  try { await run(root); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('builder file APIs preserve prefixed gzip archive contents', () => withFixture(async root => {
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'nested'), { recursive: true });
  await fs.writeFile(path.join(source, 'header.h'), 'legitimate header\n');
  await fs.writeFile(path.join(source, 'nested', 'data.txt'), 'nested content\n');
  const archive = path.join(root, 'artifact.tar.gz');
  // The same file, portable, cwd and prefix options used by builder's tar target.
  await builderTar.create({ file: archive, cwd: source, portable: true, prefix: 'bundle', gzip: true }, ['.']);
  const target = path.join(root, 'extracted');
  await extractArchive(archive, target);
  assert.equal(await fs.readFile(path.join(target, 'header.h'), 'utf8'), 'legitimate header\n');
  assert.equal(await fs.readFile(path.join(target, 'nested', 'data.txt'), 'utf8'), 'nested content\n');
}));

test('node-gyp retains its working Node-stream extraction API', () => withFixture(async root => {
  const source = path.join(root, 'source');
  const target = path.join(root, 'extracted');
  await fs.mkdir(source);
  await fs.mkdir(target);
  await fs.writeFile(path.join(source, 'header.h'), 'native build header\n');
  const archive = path.join(root, 'headers.tar.gz');
  await builderTar.create({ file: archive, cwd: source, gzip: true, prefix: 'node-headers' }, ['header.h']);
  await pipeline(Readable.from([await fs.readFile(archive)]), legacyTar.extract({
    cwd: target, strip: 1, filter: name => name.endsWith('.h')
  }));
  assert.equal(await fs.readFile(path.join(target, 'header.h'), 'utf8'), 'native build header\n');
}));

test('builder rejects chained symlink targets that escape extraction', { skip: process.platform === 'win32' }, () => withFixture(async root => {
  // GHSA-6wwr-g865-f46r; all entries and the outside marker are synthetic.
  const header = fields => {
    const buffer = Buffer.alloc(512);
    new legacyTar.Header({ size: 0, ...fields }).encode(buffer);
    return buffer;
  };
  const archive = path.join(root, 'unsafe.tar.gz');
  await fs.writeFile(path.join(root, 'outside-marker.txt'), 'outside fixture\n');
  await fs.writeFile(archive, Buffer.concat([
    header({ path: 'bundle/x/', type: 'Directory' }),
    header({ path: 'bundle/a/', type: 'Directory' }),
    header({ path: 'bundle/a/b', type: 'SymbolicLink', linkpath: '../x' }),
    header({ path: 'bundle/a/c', type: 'SymbolicLink', linkpath: 'b/../..' }),
    Buffer.alloc(1024)
  ]));
  const target = path.join(root, 'extracted');
  try { await extractArchive(archive, target); }
  catch (error) {
    assert.match(String(error), /symlink|link|path|outside|escape|TAR_BAD_ARCHIVE/i);
  }
  await assert.rejects(fs.readFile(path.join(target, 'a', 'c', 'outside-marker.txt')), error =>
    ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(error.code));
  assert.equal(await fs.readFile(path.join(root, 'outside-marker.txt'), 'utf8'), 'outside fixture\n');
}));
