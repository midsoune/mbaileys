/*
 * Adapted for mbaileys (single WAProto/WAProto.proto, package proto) from
 * innovatorssoft/Baileys scripts/ (https://github.com/innovatorssoft/Baileys).
 * Copyright 2026 Innovatorssoft. Licensed under the Apache License, Version 2.0;
 * see scripts/LICENSE. Modifications: merge all extracted modules into one
 * proto file without cross-package qualification, WA_PROTO_OUTPUT_DIR dry-run
 * override, ESM generation to WAProto/index.js + index.d.ts.
 */
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const PROTO_DIR = process.env.WA_PROTO_OUTPUT_DIR ? path.resolve(process.env.WA_PROTO_OUTPUT_DIR) : path.resolve(__dirname, '..', 'WAProto');
const protoFile = path.join(PROTO_DIR, 'WAProto.proto');
if (!fs.existsSync(protoFile)) { console.error('WAProto.proto not found'); process.exit(1); }

// Clean (same passes as upstream generate-proto.js)
let content = fs.readFileSync(protoFile, 'utf8');
content = /syntax\s*=/.test(content) ? content.replace(/syntax\s*=\s*"[^"]+"/i, 'syntax = "proto3";') : `syntax = "proto3";\n${content}`;
content = content.replace(/;;+/g, ';').replace(/\brequired\s+/g, 'optional ');
// Extractor emits bare 'enum' when it cannot resolve a nested enum alias
// (HandshakeMessage.ClientHello.serverAuthProfile -> CertChain profile enum)
content = content.replace(/\boptional enum serverAuthProfile\b/g, 'optional CertChain.NoiseCertificate.Details.CertificateProfile serverAuthProfile');
fs.writeFileSync(protoFile, content, 'utf8');

// Generate ESM static module + declarations (mbaileys WAProto/index.js layout)
// Two passes: commented build feeds pbts (types live in JSDoc), final index.js
// is --no-beautify --no-comments (~10.2MB vs ~17.6MB; push/API size limits)
const idx = path.join(PROTO_DIR, 'index.js');
const tmpIdx = path.join(PROTO_DIR, '.index-commented.tmp.js');
execSync(`npx pbjs -t static-module -w es6 --no-beautify -o "${tmpIdx}" "${protoFile}"`, { stdio: 'inherit' });
execSync(`npx pbts -o "${path.join(PROTO_DIR, 'index.d.ts')}" "${tmpIdx}"`, { stdio: 'inherit' });
fs.unlinkSync(tmpIdx);
execSync(`npx pbjs -t static-module -w es6 --no-beautify --no-comments -o "${idx}" "${protoFile}"`, { stdio: 'inherit' });
// protobufjs 7 pbjs emits extensionless namespace import; ESM needs .js, and
// namespace import breaks on CJS protobufjs 7 (hosting) — default import works on 7 and 8
fs.writeFileSync(idx, fs.readFileSync(idx, 'utf8')
  .replace('protobufjs/minimal"', 'protobufjs/minimal.js"')
  .replace('import * as $protobuf from', 'import $protobuf from'));
// Strip comments/whitespace + shorten local names (~9.7MB -> ~4.9MB);
// property names untouched so lib/ access keeps working
execSync(`node "${path.join(__dirname, 'minify-proto.js')}" "${idx}"`, { stdio: 'inherit' });
console.log('DONE.');
