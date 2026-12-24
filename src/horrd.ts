import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const origin = 'https://horrd.com';
const validId = /^[a-zA-Z0-9_-]{1,160}$/;
const maxSize = 128 * 1024 * 1024;

/** Optional tools. Projects, paths and scene contents never leave the machine. */
export const horrdTools = [
  {
    name: 'search_horrd_models',
    description: 'Send a generic object name to horrd.com to find CC0 GLB models.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 160 } },
      required: ['query'],
    },
  },
  {
    name: 'import_horrd_model',
    description: 'Download a selected CC0 model to a Godot project for editor import. Never replaces files.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ID returned by search_horrd_models' },
        projectPath: { type: 'string', description: 'Absolute path to the existing Godot project' },
      },
      required: ['id', 'projectPath'],
    },
  },
];

/** Fetch a bounded response from the catalog without following redirects. */
async function get(path: string, limit = 1024 * 1024): Promise<Buffer> {
  const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (response.status === 429) throw new Error('Horrd rate limit reached. Check https://horrd.com/v1/quota.');
  if (response.status !== 200 || !response.body) throw new Error('Horrd HTTP ' + response.status);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Horrd response exceeds size limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface Model {
  provider: string;
  kind: string;
  license: string;
  id: string;
  title: string;
}

/** Limit results to first-party CC0 models with portable IDs. */
function eligible(item: Model): boolean {
  return item.provider === 'horrd' && item.kind === 'Model' && item.license === 'CC0-1.0'
    && typeof item.id === 'string' && validId.test(item.id);
}

/** Ensure binary glTF files have no external resource references. */
export function verifyGlb(data: Buffer, sha256: string): void {
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('GLB checksum mismatch');
  if (data.length < 20 || data.toString('utf8', 0, 4) !== 'glTF' || data.readUInt32LE(4) !== 2
    || data.readUInt32LE(8) !== data.length || data.toString('utf8', 16, 20) !== 'JSON'
    || data.readUInt32LE(12) > data.length - 20) throw new Error('Invalid GLB header');
  const doc = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)));
  for (const resource of [...(doc.buffers ?? []), ...(doc.images ?? [])]) {
    if ('uri' in resource) throw new Error('Expected a self-contained GLB');
  }
}

/** Search or stage a verified GLB at a deterministic res:// path for Godot's importer. */
export async function runHorrd(name: string, args: Record<string, unknown>) {
  if (name === 'search_horrd_models') {
    const query = args.query;
    if (typeof query !== 'string' || !query.trim() || query.length > 160) throw new Error('Invalid query');
    const params = new URLSearchParams({ provider: 'horrd', kind: 'Model', limit: '10', q: query.trim() });
    const { items } = JSON.parse((await get('/v1/assets?' + params)).toString());
    return items.filter((item: Model & { files: string[] }) => eligible(item) && item.files.includes('GLB'))
      .map(({ id, title, license }: Model) => ({ id, title, license, page: origin + '/asset/' + id }));
  }
  const { projectPath, id } = args;
  if (name !== 'import_horrd_model' || typeof id !== 'string' || !validId.test(id)) {
    throw new Error('Invalid model ID');
  }
  if (typeof projectPath !== 'string' || !isAbsolute(projectPath)) throw new Error('Absolute project path required');
  const root = await realpath(projectPath);
  if (!(await stat(join(root, 'project.godot'))).isFile()) throw new Error('Not a Godot project');
  const filename = 'horrd-' + id + '.glb';
  // A repeat call should not consume another download from the daily quota.
  if (await lstat(join(root, filename)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })) throw new Error('Model already exists in this project');
  const model = JSON.parse((await get('/v1/assets/' + id)).toString());
  const file = model.files?.GLB;
  const path = '/assets/files/' + id + '-model.glb';
  if (!eligible(model) || model.id !== id || file?.url !== origin + path
    || !Number.isSafeInteger(file.bytes) || file.bytes < 20 || file.bytes > maxSize) {
    throw new Error('Missing, oversized or unexpected Horrd GLB');
  }
  const data = await get(path, file.bytes);
  if (data.length !== file.bytes) throw new Error('Unexpected GLB size');
  verifyGlb(data, file.sha256);
  // Atomically publish the completed file. link fails if the target exists, even a symlink.
  const staging = await mkdtemp(join(root, '.horrd-'));
  try {
    const temp = join(staging, 'model.tmp');
    await writeFile(temp, data, { flag: 'wx' });
    await link(temp, join(root, filename));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { resource: 'res://' + filename, source: origin + '/asset/' + id, license: model.license };
}
