/**
 * Finds scripts in Godot resource files without loading them.
 *
 * Loading a resource can run the scripts it refers to, so files are only read as text.
 * The reader accepts the plain form that Godot itself writes. Anything else is reported
 * as "could not be inspected" instead of being guessed at, so a mistake here leads to an
 * unnecessary question, not to a script that runs unnoticed.
 */

import { existsSync, readFileSync, realpathSync } from 'fs';
import { extname, isAbsolute, join, posix, relative, sep } from 'path';

const SCRIPT_EXTENSIONS = ['.gd', '.gdc', '.cs', '.gdextension'];
const TEXT_RESOURCE_EXTENSIONS = ['.tres', '.tscn'];

/** Formats whose loaders only produce data, never objects with a script. */
const DATA_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.svg', '.bmp', '.tga', '.hdr', '.exr', '.ktx', '.dds',
  '.ctex', '.ctexarray', '.ctex3d', '.ccube', '.ccubearray', '.gdshader', '.gdshaderinc', '.json',
];

interface Token {
  type: 'string' | 'name' | 'symbol';
  value: string;
  depth: number;
}

type Statement =
  | { tag: string; attributes: Map<string, Token[]> }
  | { key: string; value: Token[] };

/** Whether a path is a folder itself or something below it. Both must be real paths. */
export function isInside(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isScriptFile(path: string): boolean {
  return SCRIPT_EXTENSIONS.includes(extname(path).toLowerCase());
}

/**
 * List what could run code if a resource were loaded.
 * @param projectPath Real path of the project
 * @param resourcePath Path of the resource, starting with res://
 * @returns One line of text per finding; empty if the resource has no scripts
 */
export function inspectResource(projectPath: string, resourcePath: string): string[] {
  const findings = new Set<string>();
  const queue: Array<{ path: string; usedBy?: string }> = [{ path: resourcePath }];
  const seen = new Set<string>();
  let uids: Map<bigint, string> | undefined;

  while (queue.length > 0) {
    const { path, usedBy } = queue.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const origin = usedBy ? ` (used by ${usedBy})` : '';
    const unknown = (reason: string) => findings.add(`${path} could not be inspected: ${reason}${origin}`);

    if (isScriptFile(path)) {
      findings.add(`script ${path}${origin}`);
      continue;
    }
    if (!/^res:\/\/[^:\\]+$/.test(path)) {
      unknown('unusual path');
      continue;
    }

    const file = join(projectPath, path.slice('res://'.length));
    const extension = extname(file).toLowerCase();
    try {
      if (existsSync(`${file}.remap`)) {
        unknown('it is redirected by a .remap file');
        continue;
      }
      if (isTranslated(projectPath, path)) {
        unknown('it is redirected by a translation setting');
        continue;
      }

      // Godot loads the files named in .import instead of the file itself
      const imported = existsSync(`${file}.import`);
      if (imported) {
        for (const target of readImportTargets(readInside(projectPath, `${file}.import`))) {
          queue.push({ path: target, usedBy: path });
        }
      }
      if (!existsSync(file)) continue; // Nothing to load

      if (TEXT_RESOURCE_EXTENSIONS.includes(extension)) {
        const content = readTextResource(readInside(projectPath, file));
        if (content.hasScript) findings.add(`script attached or embedded in ${path}${origin}`);
        for (const { path: target, uid } of content.references) {
          const absolute = target.includes('://') ? target : posix.join(posix.dirname(path), target).replace(/^res:\/+/, 'res://');
          queue.push({ path: absolute, usedBy: path });
          if (uid) {
            // A known UID takes precedence over the path next to it
            uids ??= readUidCache(projectPath);
            const actual = uids.get(uidFromText(uid));
            if (actual === undefined) unknown(`${uid} is not in the project's UID cache`);
            else queue.push({ path: actual, usedBy: path });
          }
        }
      } else if (!imported && !DATA_EXTENSIONS.includes(extension)) {
        unknown('its format cannot be read');
      }
    } catch (error) {
      unknown(error instanceof Error ? error.message : String(error));
    }
  }
  return [...findings];
}

function readInside(projectPath: string, file: string): string {
  if (!isInside(projectPath, realpathSync.native(file))) throw new Error('it is outside the project');
  return readFileSync(file, 'utf8');
}

function isTranslated(projectPath: string, path: string): boolean {
  const settings = readFileSync(join(projectPath, 'project.godot'), 'utf8');
  const start = settings.indexOf('translation_remaps');
  return start !== -1 && settings.includes(path, start);
}

/** Paths that a .import file makes Godot load. */
function readImportTargets(text: string): string[] {
  const targets: string[] = [];
  for (const statement of parse(text)) {
    if ('key' in statement && /^path/.test(statement.key)) targets.push(onlyString(statement.value));
  }
  return targets;
}

function readTextResource(text: string): { hasScript: boolean; references: Array<{ path: string; uid?: string }> } {
  const references: Array<{ path: string; uid?: string }> = [];
  let hasScript = false;
  const check = (tokens: Token[]) => {
    // These build an object from a path or class name inside a value
    if (tokens.some((t) => t.type === 'name' && (t.value === 'Resource' || t.value === 'Object'))) {
      throw new Error('it contains an inline object');
    }
  };

  for (const statement of parse(text)) {
    if ('key' in statement) {
      check(statement.value);
      if (statement.key === 'script') hasScript = true;
      continue;
    }
    for (const value of statement.attributes.values()) check(value);
    const attribute = (name: string) => {
      const value = statement.attributes.get(name);
      return value && onlyString(value);
    };
    switch (statement.tag) {
      case 'ext_resource': {
        const path = attribute('path');
        if (!path) throw new Error('it has a reference without a path');
        references.push({ path, uid: attribute('uid') });
        break;
      }
      case 'gd_resource':
      case 'sub_resource':
        if (/Script|GDExtension/.test(attribute('type') ?? '') || statement.attributes.has('script_class')) hasScript = true;
        break;
      case 'gd_scene':
      case 'resource':
      case 'node':
      case 'connection':
      case 'editable':
        break;
      default:
        throw new Error('it has an unknown section');
    }
  }
  return { hasScript, references };
}

function onlyString(tokens: Token[]): string {
  if (tokens.length !== 1 || tokens[0].type !== 'string') throw new Error('unusual format');
  return tokens[0].value;
}

/**
 * Split a Godot text file into [tags] and key = value lines.
 * @throws If the text is not in the plain form that Godot writes
 */
function parse(text: string): Statement[] {
  const fail = (): never => {
    throw new Error('unusual format');
  };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) fail();

  const statements: Statement[] = [];
  let pos = 0;

  const readString = (): string => {
    let value = '';
    for (pos++; pos < text.length; pos++) {
      if (text[pos] === '"') {
        pos++;
        return value;
      }
      if (text[pos] === '\\') {
        const code = /^\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{6}))/.exec(text.slice(pos, pos + 8));
        if (code) {
          value += String.fromCodePoint(parseInt(code[1] ?? code[2], 16));
          pos += code[0].length - 1;
          continue;
        }
        pos++;
        if (text[pos] === 'u' || text[pos] === 'U') fail();
      }
      value += text[pos];
    }
    return fail();
  };

  // Read tokens up to the end of the line, or of the line where the last bracket closes
  const readTokens = (): Token[] => {
    const tokens: Token[] = [];
    let depth = 0;
    while (pos < text.length) {
      const c = text[pos];
      if (c === '\n' && depth === 0) break;
      if (c === '"') {
        tokens.push({ type: 'string', value: readString(), depth });
        continue;
      }
      const name = /[A-Za-z_]/.test(c) && /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(pos, pos + 256));
      if (name) {
        tokens.push({ type: 'name', value: name[0], depth });
        pos += name[0].length;
        continue;
      }
      if (c === ';') fail(); // Comments are never written by Godot
      if ('[({'.includes(c)) depth++;
      if (!/\s/.test(c)) tokens.push({ type: 'symbol', value: c, depth });
      if ('])}'.includes(c) && --depth < 0) fail();
      pos++;
    }
    if (depth !== 0) fail();
    return tokens;
  };

  while (true) {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (pos >= text.length) return statements;

    if (text[pos] === '[') {
      statements.push(parseTag(readTokens(), fail));
      continue;
    }

    let key: string;
    if (text[pos] === '"') {
      key = readString();
    } else {
      const end = /[\s="[\];]/.exec(text.slice(pos))?.index ?? fail();
      key = text.slice(pos, pos + end);
      pos += end;
    }
    const equals = /^ ?= ?/.exec(text.slice(pos, pos + 3)) ?? fail();
    pos += equals[0].length;
    const value = readTokens();
    // A second assignment or tag on the same line would otherwise go unnoticed
    if (!key || value.length === 0 || value.some((t) => t.value === '=' && t.type === 'symbol')) fail();
    statements.push({ key, value });
  }
}

function parseTag(tokens: Token[], fail: () => never): Statement {
  const attributes = new Map<string, Token[]>();
  const isSymbol = (i: number, value: string, depth: number) =>
    tokens[i]?.type === 'symbol' && tokens[i].value === value && tokens[i].depth === depth;
  const isName = (i: number) => tokens[i]?.type === 'name' && tokens[i].depth === 1;

  if (!isName(1)) fail();
  let i = 2;
  while (!isSymbol(i, ']', 1)) {
    const name = tokens[i]?.value;
    if (!isName(i) || !isSymbol(i + 1, '=', 1) || attributes.has(name)) fail();
    const value: Token[] = [];
    for (i += 2; i < tokens.length && !isSymbol(i, ']', 1) && !(isName(i) && isSymbol(i + 1, '=', 1)); i++) {
      if (tokens[i].type === 'symbol' && tokens[i].value === '=') fail();
      value.push(tokens[i]);
    }
    if (value.length === 0) fail();
    attributes.set(name, value);
  }
  if (i !== tokens.length - 1) fail(); // Something follows the tag on the same line
  return { tag: tokens[1].value, attributes };
}

/** Same calculation as ResourceUID::text_to_id in Godot. */
function uidFromText(text: string): bigint {
  if (!/^uid:\/\/[a-y0-8]+$/.test(text)) throw new Error('it has an unusual UID');
  let id = 0n;
  for (const c of text.slice('uid://'.length)) {
    id = id * 34n + BigInt(c >= 'a' ? c.charCodeAt(0) - 97 : 25 + Number(c));
  }
  return id & 0x7fffffffffffffffn;
}

function readUidCache(projectPath: string): Map<bigint, string> {
  const uids = new Map<bigint, string>();
  const file = ['.godot', 'godot'].map((dir) => join(projectPath, dir, 'uid_cache.bin')).find((f) => existsSync(f));
  if (!file) return uids;
  const data = readFileSync(file);
  let pos = 4;
  for (let count = data.readUInt32LE(0); count > 0; count--) {
    const id = data.readBigInt64LE(pos);
    const length = data.readUInt32LE(pos + 8);
    uids.set(id, data.toString('utf8', pos + 12, pos + 12 + length));
    pos += 12 + length;
  }
  return uids;
}
