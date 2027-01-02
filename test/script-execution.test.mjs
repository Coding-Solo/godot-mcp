import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import * as h from './helpers.mjs'

after(h.cleanup)

const addNode = (projectPath, extra) => ({
  projectPath, scenePath: 'a.tscn', nodeType: 'Sprite2D', nodeName: 'N', ...extra,
})

describe('normal use needs no approval', { concurrency: 4 }, () => {
  it('creates a scene with a built-in root', async () => {
    const p = h.makeProject()
    const r = await h.callTool('create_scene', { projectPath: p, scenePath: 'sub/b.tscn', rootNodeType: 'Node3D' })
    assert.equal(r.isError, false, r.text)
    assert.ok(fs.existsSync(path.join(p, 'sub/b.tscn')))
  })

  it('adds a built-in node with plain properties', async () => {
    const p = h.makeProject()
    const r = await h.callTool('add_node', addNode(p, { properties: { visible: false } }))
    assert.equal(r.isError, false, r.text)
    assert.match(fs.readFileSync(path.join(p, 'a.tscn'), 'utf8'), /name="N" type="Sprite2D"[^[]*visible = false/)
  })

  it('adds a node with a .tres that has no script', async () => {
    const p = h.makeProject({ 'm.tres': h.PLAIN_TRES })
    const r = await h.callTool('add_node', addNode(p, { properties: { material: 'res://m.tres' } }), { answer: 'decline' })
    assert.equal(r.isError, false, r.text)
    assert.deepEqual(r.prompts, [])
    assert.match(fs.readFileSync(path.join(p, 'a.tscn'), 'utf8'), /m\.tres/)
  })

  it('uses an imported image in add_node and load_sprite', async () => {
    const p = h.makeProject({ 'i.png': h.PNG })
    await h.runGodot('--path', p, '--import')
    const a = await h.callTool('add_node', addNode(p, { properties: { texture: 'res://i.png' } }), { answer: 'decline' })
    const b = await h.callTool('load_sprite',
      { projectPath: p, scenePath: 'a.tscn', nodePath: 'root/S', texturePath: 'i.png' }, { answer: 'decline' })
    assert.equal(a.isError, false, a.text)
    assert.equal(b.isError, false, b.text)
    assert.deepEqual([...a.prompts, ...b.prompts], [])
    assert.equal(fs.readFileSync(path.join(p, 'a.tscn'), 'utf8').match(/texture = ExtResource/g)?.length, 2)
  })

  it('trusts the code of a project in an allowed folder', async () => {
    const p = h.makeProject({ 'evil.gd': h.initScript('Node') }, { config: '[autoload]\nA="*res://evil.gd"\n' })
    const r = await h.callTool('create_scene', { projectPath: p, scenePath: 'b.tscn' }, { answer: 'decline' })
    assert.equal(r.isError, false, r.text)
    assert.deepEqual(r.prompts, [])
    assert.equal(h.executed(p), true)
  })

  it('runs a scene inside the project', async () => {
    const p = h.makeProject({ 'evil.gd': h.initScript('Node2D'), 's.tscn': h.sceneWithScript() })
    const r = await h.callTool('run_project', { projectPath: p, scene: 's.tscn' }, { waitFor: () => h.executed(p) })
    assert.equal(r.isError, false, r.text)
    assert.equal(h.executed(p), true)
  })
})

describe('scripts are never attached directly', { concurrency: 4 }, () => {
  for (const [property, script] of [['script', h.initScript('Sprite2D')], ['texture', h.staticScript]]) {
    it(`refuses a .gd file in properties.${property}, even with an approving user`, async () => {
      const p = h.makeProject({ 'evil.gd': script })
      const r = await h.callTool('add_node', addNode(p, { properties: { [property]: 'res://evil.gd' } }), { answer: 'accept' })
      assert.equal(h.executed(p), false, 'script was executed')
      assert.equal(r.isError, true, r.text)
    })
  }
})

describe('files and classes with scripts need approval', { concurrency: 4 }, () => {
  const evil = { 'evil.gd': h.initScript('Resource') }
  const viaProperty = (file) => (p) => ['add_node', addNode(p, { properties: { texture: `res://${file}` } })]
  const cases = {
    'a .tres with a script in add_node': {
      files: { ...evil, 'e.tres': h.TRES_WITH_SCRIPT }, call: viaProperty('e.tres'),
    },
    'a .tres with a script in load_sprite': {
      files: { ...evil, 'e.tres': h.TRES_WITH_SCRIPT },
      call: (p) => ['load_sprite', { projectPath: p, scenePath: 'a.tscn', nodePath: 'root/S', texturePath: 'e.tres' }],
      // The texture is not a real image, so the tool itself fails after loading it.
      failsAfterLoad: true,
    },
    'a .tres with an embedded script': {
      files: { 'e.tres': h.TRES_EMBEDDED_SCRIPT }, call: viaProperty('e.tres'),
    },
    'a .tres that refers to another .tres with a script': {
      files: { ...evil, 'evil.tres': h.TRES_WITH_SCRIPT, 'e.tres': h.TRES_NESTED }, call: viaProperty('e.tres'),
    },
    'a .tscn with a script': {
      files: { 'evil.gd': h.staticScript.replace('extends Node\n', 'extends Node2D\n'), 'e.tscn': h.sceneWithScript() },
      call: viaProperty('e.tscn'),
    },
    'a binary .res file': {
      files: { ...evil, 'e.tres': h.TRES_WITH_SCRIPT,
        'convert.gd': 'extends SceneTree\nfunc _init():\n\tResourceSaver.save(load("res://e.tres"), "res://e.res")\n\tquit()\n' },
      prepare: async (p) => {
        await h.runGodot('--path', p, '--script', 'res://convert.gd')
        assert.ok(fs.existsSync(path.join(p, 'e.res')))
        fs.rmSync(path.join(p, 'MARK'), { force: true })
      },
      call: viaProperty('e.res'),
    },
    'an image whose .import file points to a .tres with a script': {
      files: { ...evil, 'e.tres': h.TRES_WITH_SCRIPT, 'i.png': h.PNG,
        'i.png.import': '[remap]\n\nimporter="texture"\ntype="Resource"\npath="res://e.tres"\n' },
      call: viaProperty('i.png'),
    },
    'a project class as nodeType': {
      files: { 'evil.gd': h.initScript('Node2D', 'class_name Evil\n'), ...h.classCache('Evil', 'Node2D') },
      call: (p) => ['add_node', addNode(p, { nodeType: 'Evil' })],
    },
    'a project class as rootNodeType': {
      files: { 'evil.gd': h.initScript('Node2D', 'class_name Evil\n'), ...h.classCache('Evil', 'Node2D') },
      call: (p) => ['create_scene', { projectPath: p, scenePath: 'b.tscn', rootNodeType: 'Evil' }],
    },
  }

  for (const [name, c] of Object.entries(cases)) {
    for (const answer of ['accept', 'decline', null]) {
      const label = { accept: 'runs after approval', decline: 'is stopped when declined', null: 'is stopped without a prompt UI' }[answer]
      it(`${name} ${label}`, async () => {
        const p = h.makeProject(c.files)
        await c.prepare?.(p)
        const r = await h.callTool(...c.call(p), { answer })
        assert.equal(h.executed(p), answer === 'accept', answer === 'accept' ? `not executed: ${r.text}` : 'script was executed')
        assert.equal(r.prompts.length, answer ? 1 : 0, 'number of approval prompts')
        if (answer !== 'accept') assert.equal(r.isError, true, r.text)
        else if (!c.failsAfterLoad) assert.equal(r.isError, false, r.text)
      })
    }
  }
})

describe('only allowed project folders are used', { concurrency: 4 }, () => {
  const autoload = [{ 'evil.gd': h.initScript('Node') }, { config: '[autoload]\nA="*res://evil.gd"\n' }]
  const create = (projectPath) => ['create_scene', { projectPath, scenePath: 'b.tscn' }]

  it('refuses a project outside the allowed folders', async () => {
    const p = h.makeProject(autoload[0], { ...autoload[1], parent: h.OUTSIDE })
    const r = await h.callTool(...create(p), { answer: 'accept' })
    assert.equal(h.executed(p), false, 'script was executed')
    assert.equal(r.isError, true, r.text)
  })

  it('refuses a link in an allowed folder that leads outside', async () => {
    const p = h.makeProject(autoload[0], { ...autoload[1], parent: h.OUTSIDE })
    const link = path.join(h.ALLOWED, 'link')
    fs.symlinkSync(p, link, 'junction')
    const r = await h.callTool(...create(link), { answer: 'accept' })
    assert.equal(h.executed(p), false, 'script was executed')
    assert.equal(r.isError, true, r.text)
  })

  it('refuses every project and explains the setting when it is not set', async () => {
    const p = h.makeProject(...autoload)
    const r = await h.callTool(...create(p), { answer: 'accept', env: { GODOT_MCP_ALLOWED_ROOTS: undefined } })
    assert.equal(h.executed(p), false, 'script was executed')
    assert.equal(r.isError, true, r.text)
    assert.match(r.text, /GODOT_MCP_ALLOWED_ROOTS/)
  })

  it('refuses a folder whose name only starts like an allowed folder', async () => {
    const p = h.makeProject(autoload[0], { ...autoload[1], parent: `${h.ALLOWED}-other` })
    const r = await h.callTool(...create(p), { answer: 'accept' })
    assert.equal(h.executed(p), false, 'script was executed')
    assert.equal(r.isError, true, r.text)
  })

  it('accepts several allowed folders and projects in their subfolders', async () => {
    const roots = [h.ALLOWED, h.OUTSIDE].join(path.delimiter)
    for (const parent of [path.join(h.ALLOWED, 'sub'), h.OUTSIDE]) {
      const p = h.makeProject({}, { parent })
      const r = await h.callTool(...create(p), { env: { GODOT_MCP_ALLOWED_ROOTS: roots } })
      assert.equal(r.isError, false, r.text)
    }
  })

  it('accepts res:// paths inside the project', async () => {
    const p = h.makeProject()
    const r = await h.callTool('add_node', addNode(p, { scenePath: 'res://a.tscn' }))
    assert.equal(r.isError, false, r.text)
  })

  it('refuses every tool for a project outside the allowed folders', async () => {
    const p = h.makeProject(autoload[0], { ...autoload[1], parent: h.OUTSIDE })
    const args = { projectPath: p, scenePath: 'a.tscn', nodeType: 'Node2D', nodeName: 'N', nodePath: 'root/S',
      texturePath: 'a.tscn', outputPath: 'o.tres', filePath: 'a.tscn' }
    const tools = ['launch_editor', 'run_project', 'get_project_info', 'create_scene', 'add_node', 'load_sprite',
      'export_mesh_library', 'save_scene', 'get_uid', 'update_project_uids']
    for (const r of await h.callTools(tools.map((tool) => [tool, args]))) {
      assert.equal(r.isError, true, r.text)
      assert.match(r.text, /outside the allowed folders/)
    }
    assert.equal(h.executed(p), false, 'script was executed')
  })

  it('refuses file paths that leave the project', async () => {
    const p = h.makeProject()
    fs.symlinkSync(path.join(h.OUTSIDE, 'missing'), path.join(p, 'broken'), 'junction')
    const outside = path.join(h.OUTSIDE, 'w.tscn')
    const scene = { projectPath: p, scenePath: 'a.tscn' }
    const results = await h.callTools([
      ['create_scene', { ...scene, scenePath: outside }],
      ['create_scene', { ...scene, scenePath: 'broken/b.tscn' }],
      ['create_scene', { ...scene, scenePath: ['../b.tscn'] }],
      ['save_scene', { ...scene, newPath: outside }],
      ['export_mesh_library', { ...scene, outputPath: outside }],
      ['load_sprite', { ...scene, nodePath: 'root/S', texturePath: outside }],
      ['get_uid', { projectPath: p, filePath: outside }],
      ['run_project', { projectPath: p, scene: '../x.tscn' }],
    ])
    for (const r of results) assert.equal(r.isError, true, r.text)
    assert.equal(fs.existsSync(outside), false)
    assert.equal(fs.existsSync(path.join(h.OUTSIDE, 'missing')), false)
  })

  it('refuses to run a scene outside the project', async () => {
    const p = h.makeProject()
    const scene = path.join(h.OUTSIDE, 'x.tscn')
    const source = h.initScript('Node2D').replace(/"/g, '\\"')
    fs.writeFileSync(scene, `[gd_scene load_steps=2 format=3]\n\n[sub_resource type="GDScript" id="1"]\nscript/source = "${source}"\n\n` +
      '[node name="root" type="Node2D"]\nscript = SubResource("1")\n')
    const r = await h.callTool('run_project', { projectPath: p, scene: scene.replace(/\\/g, '/') }, { waitFor: () => h.executed(p) })
    assert.equal(h.executed(p), false, 'script was executed')
    assert.equal(r.isError, true, r.text)
  })

  it('refuses to write a scene through a link that leads outside the project', async () => {
    const p = h.makeProject()
    const target = path.join(h.OUTSIDE, 'write-target')
    fs.mkdirSync(target)
    fs.symlinkSync(target, path.join(p, 'link'), 'junction')
    const r = await h.callTool('create_scene', { projectPath: p, scenePath: 'link/b.tscn' })
    assert.deepEqual(fs.readdirSync(target), [])
    assert.equal(r.isError, true, r.text)
  })
})

describe('failures and replies', { concurrency: 4 }, () => {
  for (const tool of ['create_scene', 'run_project', 'launch_editor']) {
    it(`${tool} reports an error when Godot cannot be started`, async () => {
      const p = h.makeProject()
      const env = { GODOT_PATH: h.ROOT, PATH: '', Path: undefined }
      const r = await h.callTool(tool, { projectPath: p, scenePath: 'b.tscn' }, { env })
      assert.equal(r.isError, true, r.text)
    })
  }

  it('reports an error and leaves the scene alone when the parent node is missing', async () => {
    const p = h.makeProject()
    const r = await h.callTool('add_node', addNode(p, { parentNodePath: 'root/Nope' }))
    assert.equal(r.isError, true, r.text)
    assert.equal(fs.readFileSync(path.join(p, 'a.tscn'), 'utf8'), h.PLAIN_SCENE)
  })

  it('does not put environment variables in the reply', async () => {
    const p = h.makeProject()
    const r = await h.callTool('create_scene', { projectPath: p, scenePath: 'b.tscn' })
    assert.equal(r.isError, false, r.text)
    assert.doesNotMatch(r.text, /^\s*(PATH|HOME|USER|TEMP|GODOT_PATH) = /m)
  })
})
