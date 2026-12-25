const [major, minor] = process.versions.node.split('.').map(Number)
const ok = (major === 20 && minor >= 19) || major > 22 || (major === 22 && minor >= 12)
if (!ok) {
  console.error(`\nThis package requires Node.js ^20.19.0 || >=22.12.0.\nYou are using Node.js ${process.versions.node}.\n`)
  process.exit(1)
}
