"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function scanNextBundle(projectRoot = process.cwd()) {
  const chunksDir = path.join(projectRoot, ".next", "static", "chunks");
  const files = walkFiles(chunksDir).filter((f) => f.endsWith(".js") || f.endsWith(".css"));
  const entries = files
    .map((f) => {
      const buf = fs.readFileSync(f);
      const gz = zlib.gzipSync(buf, { level: 9 });
      return {
        file: path.relative(path.join(projectRoot, ".next", "static"), f).replace(/\\/g, "/"),
        ext: path.extname(f),
        rawBytes: buf.length,
        gzipBytes: gz.length,
      };
    })
    .sort((a, b) => b.rawBytes - a.rawBytes);

  const js = entries.filter((e) => e.ext === ".js");
  const css = entries.filter((e) => e.ext === ".css");
  const sum = (arr, key) => arr.reduce((acc, item) => acc + item[key], 0);

  return {
    jsChunkCount: js.length,
    jsTotalRawBytes: sum(js, "rawBytes"),
    jsTotalGzipBytes: sum(js, "gzipBytes"),
    cssChunkCount: css.length,
    cssTotalRawBytes: sum(css, "rawBytes"),
    cssTotalGzipBytes: sum(css, "gzipBytes"),
    top10JsChunks: js.slice(0, 10),
    cssChunks: css,
  };
}

module.exports = { scanNextBundle };

if (require.main === module) {
  const targetDir = process.argv[2] || process.cwd();
  const report = scanNextBundle(targetDir);
  console.log(JSON.stringify(report, null, 2));
}
