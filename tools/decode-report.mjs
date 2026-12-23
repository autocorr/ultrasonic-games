#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Turns report codes written down from the diagnostics page back into readable values.
import { pathToFileURL } from "node:url";
import { decodeReport, ReportError } from "../site/src/diag/report.js";

const USAGE = `Usage: node tools/decode-report.mjs CODE [CODE ...]
       node tools/decode-report.mjs < codes.txt      (one code per line, # starts a comment)
Case, spaces and hyphens do not matter; O is read as 0, I and L as 1.
Quote a code that you type with spaces.`;

function showValue({ key, value, unit, bound }) {
  if (value === null) return "not measured";
  if (typeof value === "boolean") return value ? "yes" : "no";
  const names = { ios: "iOS or iPadOS", android: "Android", webkit: "WebKit", chromium: "Chromium", gecko: "Gecko" };
  if ((key === "os" || key === "engine") && names[value]) return names[value];
  const prefix = bound === "atLeast" ? "≥ " : bound === "atMost" ? "≤ " : "";
  const suffix = unit && value !== "other" ? ` ${unit}` : "";
  return `${prefix}${value}${suffix}`;
}

/**
 * @param {ReturnType<typeof decodeReport>} report
 * @returns {string} an aligned, readable listing
 */
export function formatReport(report) {
  const width = Math.max(...report.fields.map((f) => f.label.length));
  const lines = [`${report.test} report, format ${report.version}: ${report.code}`];
  for (const field of report.fields) lines.push(`  ${field.label.padEnd(width)}  ${showValue(field)}`);
  if (report.test === "ENV" && report.values.contextRate === null) {
    lines.push("  Note: no audio session was open, so the two \"reported off\" lines were not checked.");
  }
  return lines.join("\n");
}

/** Joins "1A0X HGFE …" given unquoted: no whole code is as short as one group. */
function joinGroups(args) {
  const isGroup = (a) => a.replace(/[^0-9A-Za-z]/g, "").length <= 4;
  return args.length > 1 && args.every(isGroup) ? [args.join("")] : args;
}

/**
 * @param {string[]} args command-line arguments
 * @param {{stdin?: AsyncIterable<any> & {isTTY?: boolean}, out?: (s: string) => void, err?: (s: string) => void}} [io]
 * @returns {Promise<number>} exit status: 0 all decoded, 1 some failed, 2 no input
 */
export async function main(args, { stdin = process.stdin, out = console.log, err = console.error } = {}) {
  if (args.includes("-h") || args.includes("--help")) {
    out(USAGE);
    return 0;
  }
  let codes = joinGroups(args);
  if (!codes.length && !stdin.isTTY) {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    codes = text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
  }
  if (!codes.length) {
    err(USAGE);
    return 2;
  }
  let failed = 0;
  for (const code of codes) {
    try {
      out(`${formatReport(decodeReport(code))}\n`);
    } catch (e) {
      if (!(e instanceof ReportError)) throw e;
      failed++;
      err(`Cannot decode "${code}": ${e.message}\n`);
    }
  }
  if (failed && codes.length > 1) err(`${failed} of ${codes.length} codes failed.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
