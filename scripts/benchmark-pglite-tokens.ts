// Benchmark for pgliteTokens SQL tokenizer: bun scripts/benchmark-pglite-tokens.ts [iterations]
//
// pgliteTokens runs on every Query/Parse message through the PGlite wire
// protocol (from copyInput in bufferPgliteCopy and individualDeallocate in
// createPglitePool). This measures tokenizer throughput on realistic SQL
// workloads: large INSERT statements and multi-statement dump files.
import { pgliteTokens } from "../packages/environments/src/pglite-copy.js";

const iterations = Number(process.argv[2] ?? 15);

function generateInsert(rows: number): string {
  const parts: string[] = ["INSERT INTO t (id, name, data) VALUES "];
  for (let i = 0; i < rows; i++) {
    if (i > 0) parts.push(",");
    parts.push(`(${i},'name_${i}','payload ${i} with (parens) and ''quotes''')`);
  }
  return `${parts.join("")};`;
}

function generateDump(statements: number): string {
  const parts: string[] = [];
  for (let i = 0; i < statements; i++) {
    parts.push(`CREATE TABLE t${i}(id int, name text);`);
    parts.push(`INSERT INTO t${i} VALUES(1,'a'),(2,'b'),(3,'c');`);
    parts.push(`-- comment line`);
    parts.push(`/* block comment */`);
    parts.push(`SELECT * FROM t${i} WHERE id = 1;`);
  }
  return parts.join("\n");
}

function generateLiterals(count: number): string {
  const parts: string[] = ["SELECT "];
  for (let i = 0; i < count; i++) {
    if (i > 0) parts.push(",");
    parts.push(`'literal ${i} with ''escaped'' quotes and (parens) and $dollar$'`);
  }
  return `${parts.join("")};`;
}

interface Workload {
  name: string;
  sql: string;
}

const workloads: Workload[] = [
  { name: "insert_20k_rows", sql: generateInsert(20_000) },
  { name: "insert_50k_rows", sql: generateInsert(50_000) },
  { name: "dump_5k_statements", sql: generateDump(5_000) },
  { name: "dump_20k_statements", sql: generateDump(20_000) },
  { name: "literals_5k", sql: generateLiterals(5_000) },
];

function stats(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  return { median, mean, min: sorted[0], max: sorted[sorted.length - 1] };
}

console.log(`pgliteTokens benchmark: ${iterations} iterations per workload`);
console.log(`Bun ${Bun.version} on ${process.platform} ${process.arch}`);
console.log("");

let totalOriginal = 0;
let totalBytes = 0;

for (const { name, sql } of workloads) {
  // Warm-up
  for (let i = 0; i < 5; i++) pgliteTokens(sql);
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    pgliteTokens(sql);
    times.push(performance.now() - start);
  }
  const { median, mean, min, max } = stats(times);
  const mbPerSec = sql.length / 1024 / 1024 / (median / 1000);
  totalOriginal += median;
  totalBytes += sql.length;
  console.log(
    `${name}: bytes=${sql.length} median=${median.toFixed(3)}ms mean=${mean.toFixed(3)}ms min=${min.toFixed(3)}ms max=${max.toFixed(3)}ms throughput=${mbPerSec.toFixed(1)}MB/s`,
  );
}

const overallMbPerSec = totalBytes / 1024 / 1024 / (totalOriginal / 1000);
console.log("");
console.log(
  `TOTAL: ${totalOriginal.toFixed(3)}ms across ${totalBytes} bytes (${overallMbPerSec.toFixed(1)} MB/s)`,
);
