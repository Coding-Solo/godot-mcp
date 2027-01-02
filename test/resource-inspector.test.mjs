import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { inspectResource } from '../build/resource-inspector.js'
import * as h from './helpers.mjs'

after(h.cleanup)

const inspect = (files, target = 'res://r.tres') => inspectResource(h.makeProject(files), target)
const resource = (body) => `[gd_resource type="Resource" format=3]\n\n[resource]\n${body}\n`

/** Build .godot/uid_cache.bin from [id, path] pairs. */
function uidCache(entries) {
  const count = Buffer.alloc(4)
  count.writeUInt32LE(entries.length)
  return Buffer.concat([count, ...entries.flatMap(([id, file]) => {
    const head = Buffer.alloc(12)
    head.writeBigInt64LE(id, 0)
    head.writeUInt32LE(Buffer.byteLength(file), 8)
    return [head, Buffer.from(file)]
  })])
}

describe('resources without scripts', () => {
  const cases = {
    'plain material': { 'r.tres': h.PLAIN_TRES },
    'text that mentions scripts': { 'r.tres': resource('metadata/note = "description; script = res://evil.gd [x]"') },
    'multi-line values': { 'r.tres': resource('metadata/a = {\n"k": [1, 2.5e-3, true, null],\n"v": Vector2(1, 2)\n}\nmetadata/b = &"n"') },
    'sub-resources and typed arrays': {
      'r.tres': '[gd_resource type="Theme" load_steps=2 format=3]\n\n[sub_resource type="StyleBoxFlat" id="S_1"]\nbg_color = Color(1, 0, 0, 1)\n\n' +
        '[resource]\nButton/styles/normal = SubResource("S_1")\nmetadata/x = Array[StyleBoxFlat]([SubResource("S_1")])\n',
    },
    'references to clean files': {
      'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Material" path="res://m.tres" id="1"]\n' +
        '[ext_resource type="Texture2D" path="i.png" id="2"]\n\n[resource]\nmetadata/m = ExtResource("1")\n',
      'm.tres': h.PLAIN_TRES, 'i.png': h.PNG,
    },
    'a UID that matches its path': {
      'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Material" uid="uid://b" path="res://m.tres" id="1"]\n\n[resource]\n',
      'm.tres': h.PLAIN_TRES, '.godot/uid_cache.bin': uidCache([[1n, 'res://m.tres']]),
    },
    'Windows line endings': { 'r.tres': h.PLAIN_TRES.replace(/\n/g, '\r\n') },
  }
  for (const [name, files] of Object.entries(cases)) {
    it(name, () => assert.deepEqual(inspect(files), []))
  }
})

describe('scripts and anything unclear are reported', () => {
  const evil = { 'evil.gd': h.initScript('Resource') }
  const body = (text) => ({ 'r.tres': resource(text), ...evil })
  const cases = {
    'script property': body('script = ExtResource("1")'),
    'script property without spaces': body('script=ExtResource("1")'),
    'quoted property name': body('"script" = ExtResource("1")'),
    'escaped property name': body('"\\u0073cript" = ExtResource("1")'),
    'property name split by spaces': body('scr ipt = ExtResource("1")'),
    'property name split by a line break': body('scr\nipt = ExtResource("1")'),
    'second assignment on the same line': body('metadata/a = 1 script = ExtResource("1")'),
    'tag on the same line as a value': body('metadata/a = 1 [sub_resource type="GDScript" id="1"]'),
    'assignment after a tag on the same line': { 'r.tres': '[gd_resource type="Resource" format=3]\n[resource] script = ExtResource("1")\n' },
    'quote hidden in a comment': body('metadata/a = 1 ; "\nscript = ExtResource("1")\n; "'),
    'value on the next line': body('metadata/a =\nscript = ExtResource("1")'),
    'inline object': body('metadata/a = Object(GDScript,"script/source":"")'),
    'inline resource path': body('metadata/a = Resource("res://evil.gd")'),
    'embedded script type': { 'r.tres': '[gd_resource type="Resource" format=3]\n\n[sub_resource type="GDScript" id="1"]\n\n[resource]\n' },
    'script under another type name': { ...evil, 'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Texture2D" path="res://evil.gd" id="1"]\n\n[resource]\n' },
    'path given twice': { ...evil, 'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Texture2D" path="res://i.png" path="res://evil.gd" id="1"]\n\n[resource]\n' },
    'relative path': { ...evil, 'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="evil.gd" id="1"]\n\n[resource]\n' },
    'UID that leads to another file': {
      ...evil, 'm.tres': h.PLAIN_TRES, 'evil.tres': h.TRES_WITH_SCRIPT, '.godot/uid_cache.bin': uidCache([[1n, 'res://evil.tres']]),
      'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Material" uid="uid://b" path="res://m.tres" id="1"]\n\n[resource]\n',
    },
    'unknown UID': {
      'm.tres': h.PLAIN_TRES,
      'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Material" uid="uid://b" path="res://m.tres" id="1"]\n\n[resource]\n',
    },
    '.remap file': { 'r.tres': h.PLAIN_TRES, 'r.tres.remap': '[remap]\npath="res://evil.gd"\n', ...evil },
    '.import file next to a .tres': { 'r.tres': h.PLAIN_TRES, 'r.tres.import': '[remap]\npath="res://evil.gd"\n', ...evil },
    '.import file for one platform': { 'r.tres': h.PLAIN_TRES, 'r.tres.import': '[remap]\npath.s3tc="res://evil.gd"\n', ...evil },
    'unfinished text': body('metadata/a = "'),
  }
  for (const [name, files] of Object.entries(cases)) {
    it(name, () => assert.notDeepEqual(inspect(files), []))
  }

  it('file reached through a link that leads outside', () => {
    const p = h.makeProject({ 'r.tres': '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Material" path="res://link/m.tres" id="1"]\n\n[resource]\n' })
    fs.writeFileSync(path.join(h.OUTSIDE, 'm.tres'), h.PLAIN_TRES)
    fs.symlinkSync(h.OUTSIDE, path.join(p, 'link'), 'junction')
    assert.match(inspectResource(p, 'res://r.tres').join(), /outside the project/)
  })

  it('files that refer to each other', () => {
    const ref = (file) => `[gd_resource type="Resource" format=3]\n\n[ext_resource type="Resource" path="res://${file}" id="1"]\n\n[resource]\n`
    assert.deepEqual(inspect({ 'r.tres': ref('s.tres'), 's.tres': ref('r.tres') }), [])
  })
})

it('accepts files that Godot saved itself', async () => {
  const p = h.makeProject({
    'i.png': h.PNG,
    'save.gd': `extends SceneTree
func _init():
	var m = StandardMaterial3D.new()
	m.albedo_texture = load("res://i.png")
	m.set_meta("text", "a \\"quoted\\" ; [line]\\nscript = 1")
	m.set_meta("data", {"k": [Vector3(1, 2, 3), NodePath("a/b:c"), &"n"], 2: PackedFloat32Array([0.5, -1e-9])})
	ResourceSaver.save(m, "res://material.tres")
	var t = Theme.new()
	t.set_stylebox("normal", "Button", StyleBoxFlat.new())
	t.set_color("font_color", "Label", Color(0.1, 0.2, 0.3))
	ResourceSaver.save(t, "res://theme.tres")
	var a = Animation.new()
	a.add_track(Animation.TYPE_VALUE)
	a.track_set_path(0, "Node:position")
	a.track_insert_key(0, 0.5, Vector2(1, 2))
	ResourceSaver.save(a, "res://animation.tres")
	var g = GradientTexture2D.new()
	g.gradient = Gradient.new()
	ResourceSaver.save(g, "res://gradient.tres")
	var root = MeshInstance3D.new()
	root.mesh = BoxMesh.new()
	root.material_override = load("res://material.tres")
	root.add_to_group("enemies", true)
	var s = PackedScene.new()
	s.pack(root)
	ResourceSaver.save(s, "res://scene.tscn")
	quit()
`,
  })
  await h.runGodot('--path', p, '--import')
  await h.runGodot('--path', p, '--script', 'res://save.gd')
  await h.runGodot('--path', p, '--import')
  for (const file of ['material.tres', 'theme.tres', 'animation.tres', 'gradient.tres', 'scene.tscn']) {
    assert.ok(fs.existsSync(path.join(p, file)), file)
    assert.deepEqual(inspectResource(p, `res://${file}`), [], fs.readFileSync(path.join(p, file), 'utf8'))
  }
})
