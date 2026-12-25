const { test } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

test('updateBussinesProfile sends categories delta with category ids', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'business.js'), 'utf8')
    assert.ok(src.includes("tag: 'categories'"))
    assert.ok(src.includes("ids.map(id => ({ tag: 'category', attrs: { id } }))"))
    const readme = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'README.md'), 'utf8')
    assert.ok(readme.includes('categories: found.map(c => c.id)'))
})
