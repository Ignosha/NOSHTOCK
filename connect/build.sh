#!/bin/sh
set -eu
cd "$(dirname "$0")"
../node_modules/.bin/esbuild server.mjs --platform=node --bundle --format=cjs --outfile=server.cjs
zip -j NOSHTOCK-Connect.mcpb manifest.json server.cjs
