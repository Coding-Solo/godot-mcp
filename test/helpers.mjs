import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const execFileAsync = promisify(execFile)
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js')

export const GODOT = process.env.GODOT_PATH
if (!GODOT || !fs.existsSync(GODOT) || !fs.statSync(GODOT).isFile()) {
  throw new Error('Set GODOT_PATH to a Godot 4.4+ executable file before running the tests.')
}

// realpath: the temp folder can itself be a link (macOS) or a short name (Windows).
export const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'godot-mcp-test-')))
export const ALLOWED = path.join(ROOT, 'allowed')
export const OUTSIDE = path.join(ROOT, 'outside')
fs.mkdirSync(ALLOWED)
fs.mkdirSync(OUTSIDE)

export const cleanup = () => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

// Every test script does one harmless thing: it creates res://MARK.
const WRITE_MARK = 'FileAccess.open("res://MARK", FileAccess.WRITE).close()'
export const initScript = (base, header = '') => `${header}extends ${base}\nfunc _init():\n\t${WRITE_MARK}\n`
export const staticScript = `extends Node\nstatic func _static_init():\n\t${WRITE_MARK}\n`

export const PLAIN_SCENE =
  '[gd_scene format=3]\n\n[node name="root" type="Node2D"]\n\n[node name="S" type="Sprite2D" parent="."]\n'
export const sceneWithScript = (script = 'res://evil.gd') =>
  `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="${script}" id="1"]\n\n` +
  '[node name="root" type="Node2D"]\nscript = ExtResource("1")\n'
export const PLAIN_TRES = '[gd_resource type="CanvasItemMaterial" format=3]\n\n[resource]\nblend_mode = 1\n'
export const TRES_WITH_SCRIPT =
  '[gd_resource type="Resource" load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://evil.gd" id="1"]\n\n' +
  '[resource]\nscript = ExtResource("1")\n'
export const TRES_EMBEDDED_SCRIPT =
  '[gd_resource type="Resource" load_steps=2 format=3]\n\n[sub_resource type="GDScript" id="1"]\n' +
  `script/source = "${initScript('Resource').replace(/"/g, '\\"')}"\n\n[resource]\nscript = SubResource("1")\n`
export const TRES_NESTED =
  '[gd_resource type="CanvasItemMaterial" load_steps=2 format=3]\n\n[ext_resource type="Resource" path="res://evil.tres" id="1"]\n\n' +
  '[resource]\nmetadata/inner = ExtResource("1")\n'
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

export const classCache = (name, base) => ({
  '.godot/global_script_class_cache.cfg':
    `list=[{"base": &"${base}","class": &"${name}","icon": "","is_abstract": false,"is_tool": false,` +
    '"language": &"GDScript","path": "res://evil.gd"}]\n',
})

let count = 0
export function makeProject(files = {}, { parent = ALLOWED, config = '' } = {}) {
  const dir = path.join(parent, `p${++count}`)
  const all = {
    'project.godot': `config_version=5\n[application]\nconfig/name="godot-mcp-test"\n${config}`,
    'a.tscn': PLAIN_SCENE,
    ...files,
  }
  for (const [name, content] of Object.entries(all)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return dir
}

export const executed = (dir) => fs.existsSync(path.join(dir, 'MARK'))
export const runGodot = (...args) => execFileAsync(GODOT, ['--headless', ...args], { timeout: 60000 })

/**
 * Call one tool on a fresh server.
 * answer: 'accept' | 'decline' | 'cancel', or null for a client that cannot show a prompt.
 */
export async function callTool(name, args, options) {
  return (await callTools([[name, args]], options))[0]
}

/** Call several tools in order on one fresh server. */
export async function callTools(calls, { answer = null, env = {}, waitFor } = {}) {
  const prompts = []
  const client = new Client(
    { name: 'godot-mcp-test', version: '0' },
    { capabilities: answer ? { elicitation: { form: {} } } : {} }
  )
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      prompts.push(params.message)
      return answer === 'accept' ? { action: answer, content: {} } : { action: answer }
    })
  }
  const serverEnv = { ...process.env, GODOT_PATH: GODOT, GODOT_MCP_ALLOWED_ROOTS: ALLOWED, ...env }
  for (const key of Object.keys(serverEnv)) if (serverEnv[key] === undefined) delete serverEnv[key]
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER], env: serverEnv, stderr: 'ignore' })
  )
  try {
    const results = []
    for (const [name, args] of calls) {
      const { isError, content } = await client.callTool({ name, arguments: args })
      results.push({ isError: isError === true, text: content.map((c) => c.text).join('\n'), prompts })
    }
    if (waitFor) {
      const end = Date.now() + 5000
      while (!waitFor() && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
      await client.callTool({ name: 'stop_project', arguments: {} })
    }
    return results
  } finally {
    await client.close()
  }
}
