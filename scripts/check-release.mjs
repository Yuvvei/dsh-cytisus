import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'

const read = path => readFileSync(path, 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const tag = 'v' + pkg.version
assert.equal(pkg.name, 'dsh-cytisus')
assert.equal(pkg.private, true)
assert.equal(pkg.dsh.manifestVersion, 1)
assert.match(pkg.version, /^\d+\.\d+\.\d+(-rc\.\d+)?$/)
assert.deepEqual(process.argv.slice(2), [tag], '请提供唯一标签 ' + tag)
for (const entry of [lock, lock.packages['']]) {
  assert.equal(entry.name, pkg.name)
  assert.equal(entry.version, pkg.version)
}
assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies)
assert.equal(JSON.parse(read('node_modules/vite/package.json')).version, pkg.dependencies.vite)
assert.match(read(pkg.dsh.bundle.patch), /^\s*- id: dsh-cytisus\s*$/m)
for (const file of [pkg.main, pkg.exports['./client'], pkg.exports['./icon'], 'dist/index.html']) {
  assert.ok(statSync(file).size, file)
}
const assets = [...read('dist/index.html').matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)]
assert.ok(assets.some(([, path]) => path.endsWith('.js')), '缺少工作台脚本')
for (const [, path] of assets) assert.ok(statSync('dist/' + path).size, path)
createRequire(import.meta.url)('@resvg/resvg-js')
assert.ok(read('README.md').includes(`DSH 插件 **${pkg.version}**、工作台 **${pkg.workbenchVersion}**`))
assert.equal(read('CHANGELOG.md').match(/^## .+$/m)?.[0], `## ${pkg.version} · 工作台 ${pkg.workbenchVersion}`)
console.log(tag, '版本、入口、原生模块和构建文件检查通过。仍需人工验收。')
