# WAProto extraction scripts

Extracts the protobuf definitions from WhatsApp Web and writes the single-file
schema used by mbaileys: `WAProto/WAProto.proto` (`package proto`), then
generates `WAProto/index.js` (ESM static module) and `WAProto/index.d.ts`.

Run by `.github/workflows/update-proto.yml` on a schedule, which opens a pull
request with the updated proto and `lib/Defaults/baileys-version.json`.
Locally: `cd scripts && npm ci && npm run build`.
`protobufjs` is pinned to 7.6.6 here for generation only; the library
runtime uses `^8.8.0` from the root package.json, and the generated
`WAProto/index.js` works with both (see generate-proto.js).
Set `WA_PROTO_OUTPUT_DIR=/tmp/out` for a dry run that writes there instead and
does not touch `baileys-version.json`.

## Attribution

Adapted from the `scripts/` directory of
[innovatorssoft/Baileys](https://github.com/innovatorssoft/Baileys)
(Copyright 2026 Innovatorssoft), licensed under the Apache License, Version
2.0 — see `LICENSE` in this directory. Modifications for mbaileys: all
extracted modules are merged into one proto file without cross-package
qualification, types already in the repo proto that the web bootstrap no
longer exposes are preserved, generation targets the ESM `WAProto/index.js` layout, and the
dry-run output override above was added.
