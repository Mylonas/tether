#!/usr/bin/env node
// Detects (and with --fix repairs) text-encoding damage in tracked files:
//   - files that are not valid UTF-8
//   - U+FFFD replacement characters
//   - mojibake: UTF-8 bytes mis-read as Windows-1252/Latin-1 (e.g. Greek
//     "Δρόμος" -> "Î”ÏÏŒÎ¼Î¿Ï‚", Russian "Цена" -> "Ð¦ÐµÐ½Ð°", "€" -> "â‚¬")
// Covers EN, EL and RU content plus all data/source files.
// Usage: node scripts/check-encoding.mjs [--fix] [--staged] [files...]
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const TEXT_EXT = /\.(md|mdx|json|mjs|cjs|js|jsx|ts|tsx|css|html|ya?ml|txt|csv|xml|svg|kt|kts|gradle|properties|py|sh|toml)$/i;
const SKIP = /(^|\/)(node_modules|\.next|out|public\/vendor)\//;

// Windows-1252 0x80-0x9F -> Unicode
const CP1252 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};
const UNI_TO_BYTE = new Map(Object.entries(CP1252).map(([b, u]) => [u, +b]));
const CONT = "\\u0080-\\u00BF" + [...UNI_TO_BYTE.keys()].map((u) => "\\u" + u.toString(16).padStart(4, "0")).join("");
// lead byte (Ã Â Î Ï Ð Ñ â etc. = 0xC2-0xF4) followed by a continuation-byte char
const MOJIBAKE = new RegExp(`[\\u00C2-\\u00F4][${CONT}]`, "u");
const MOJIBAKE_G = new RegExp(`[\\u00C2-\\u00F4][${CONT}]`, "gu");

function toBytes(str) {
  const out = [];
  for (const ch of str) {
    const c = ch.codePointAt(0);
    if (c < 0x100) out.push(c);
    else if (UNI_TO_BYTE.has(c)) out.push(UNI_TO_BYTE.get(c));
    else return null;
  }
  return Buffer.from(out);
}
const strict = new TextDecoder("utf-8", { fatal: true });

// Repair runs of Latin-1/cp1252 characters that decode as valid UTF-8.
function repair(text) {
  const runRe = new RegExp(`[\\u0000-\\u00FF${[...UNI_TO_BYTE.keys()].map((u) => "\\u" + u.toString(16).padStart(4, "0")).join("")}]+`, "gu");
  let s = text;
  for (let pass = 0; pass < 3 && MOJIBAKE.test(s); pass++) {
    s = s.replace(runRe, (run) => {
      if (!MOJIBAKE.test(run)) return run;
      const b = toBytes(run);
      if (!b) return run;
      try {
        return strict.decode(b);
      } catch {
        // fall back to whitespace-separated tokens
        return run.replace(/\S+/g, (tok) => {
          if (!MOJIBAKE.test(tok)) return tok;
          try { return strict.decode(toBytes(tok)); } catch { return tok; }
        });
      }
    });
  }
  return s;
}

// Percent-encoded mojibake inside URLs (e.g. maps links built from bad text).
const PCT_RUN = /(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9._~\-])*%[0-9A-Fa-f]{2}(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9._~\-])*/g;
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}
function hasPctMojibake(line) {
  for (const m of line.match(PCT_RUN) || []) {
    const d = safeDecode(m);
    if (d && (MOJIBAKE.test(d) || d.includes("�"))) return true;
  }
  return false;
}
function repairPct(text) {
  return text.replace(PCT_RUN, (m) => {
    const d = safeDecode(m);
    if (!d || !MOJIBAKE.test(d)) return m;
    const r = repair(d);
    return r === d ? m : encodeURIComponent(r);
  });
}
const isBad = (l) => l.includes("�") || MOJIBAKE.test(l) || hasPctMojibake(l);

const args = process.argv.slice(2);
const fix = args.includes("--fix");
const staged = args.includes("--staged");
let files = args.filter((a) => !a.startsWith("--"));
if (!files.length) {
  const gitArgs = staged ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"] : ["ls-files"];
  files = execFileSync("git", gitArgs, { encoding: "utf8" }).split("\n").filter(Boolean);
}
files = files.filter((f) => TEXT_EXT.test(f) && !SKIP.test(f) && fs.existsSync(f) && f !== "scripts/check-encoding.mjs");

const problems = [];
let fixed = 0;
for (const f of files) {
  const buf = fs.readFileSync(f);
  let text;
  try {
    text = strict.decode(buf);
  } catch {
    problems.push(`${f}: not valid UTF-8`);
    continue;
  }
  const lines = text.split("\n");
  const bad = [];
  lines.forEach((l, i) => {
    if (l.includes("�")) bad.push(`${i + 1}: replacement char U+FFFD`);
    else if (MOJIBAKE.test(l)) bad.push(`${i + 1}: mojibake "${(l.match(MOJIBAKE_G) || []).slice(0, 3).join(" ")}" in ${l.trim().slice(0, 70)}`);
    else if (hasPctMojibake(l)) bad.push(`${i + 1}: URL-encoded mojibake in ${l.trim().slice(0, 70)}`);
  });
  if (!bad.length) continue;
  if (fix) {
    const out = repairPct(repair(text));
    if (out !== text) {
      fs.writeFileSync(f, out);
      fixed++;
      const left = out.split("\n").filter(isBad).length;
      if (!left) continue;
      problems.push(`${f}: ${left} line(s) still bad after --fix`);
      continue;
    }
  }
  problems.push(`${f}: ${bad.length} bad line(s)\n    ` + bad.slice(0, 5).join("\n    "));
}

if (fix && fixed) console.log(`check-encoding: repaired ${fixed} file(s)`);
if (problems.length) {
  console.error("check-encoding: encoding problems found\n" + problems.join("\n"));
  console.error("Run `node scripts/check-encoding.mjs --fix` to repair mojibake automatically.");
  process.exit(1);
}
console.log(`check-encoding: ${files.length} file(s) OK`);
