/*
 * Minify WAProto/index.js: strip comments/blank lines/whitespace and
 * shorten local names with terser. Property names are NOT mangled
 * (proto.* fields and encode/decode/verify/convert/fromObject/toObject
 * are accessed from lib/, so every generated method is kept).
 * Usage: node minify-proto.js [path-to-index.js]
 */
const fs = require('fs');
const path = require('path');
const { minify } = require('terser');

async function main() {
  const file = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(__dirname, '..', 'WAProto', 'index.js');
  const code = fs.readFileSync(file, 'utf8');
  const result = await minify(code, {
    module: true,
    compress: { passes: 2 },
    mangle: { toplevel: false },
    format: { comments: false }
  });
  if (!result.code) throw new Error('terser produced no output');
  fs.writeFileSync(file, result.code + '\n', 'utf8');
  console.log(`minified ${file}: ${(code.length / 1048576).toFixed(2)}MB -> ${(result.code.length / 1048576).toFixed(2)}MB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
