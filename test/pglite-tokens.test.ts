import { expect, test } from "bun:test";
import { pgliteTokens } from "../packages/environments/src/pglite-copy.js";

// Regression tests for the pgliteTokens SQL tokenizer. The optimized
// implementation uses sticky regexes and charCodeAt instead of
// sql.slice(at).match(/^.../i); these tests lock in the exact semantic
// behavior of the original implementation across all token classes.
//
// Key behaviors verified against the original:
// - Numbers are NOT word tokens (words must start with [a-zA-Z_])
// - Literal text preserves raw content including escape sequences
// - The E/e prefix before a single quote enables backslash escapes
// - Unterminated strings drop the final character (slice(begin, at-1) quirk)
// - Depth can go negative on unbalanced closing parens

test("pgliteTokens: basic words, depth tracking, and semicolons", () => {
  expect(pgliteTokens("SELECT * FROM t")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "T", depth: 0 },
  ]);
  // Numbers are not word tokens; only parens affect depth
  expect(pgliteTokens("SELECT (1 + (2))")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Words can contain digits after the first character
  expect(pgliteTokens("a1 b2")).toEqual([
    { word: "A1", depth: 0 },
    { word: "B2", depth: 0 },
  ]);
  expect(pgliteTokens("foo;bar")).toEqual([
    { word: "FOO", depth: 0 },
    { word: ";", depth: 0 },
    { word: "BAR", depth: 0 },
  ]);
  expect(pgliteTokens("(;);")).toEqual([
    { word: ";", depth: 1 },
    { word: ";", depth: 0 },
  ]);
});

test("pgliteTokens: case insensitivity and underscore/dollar in words", () => {
  expect(pgliteTokens("select Copy from stdin")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "COPY", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "STDIN", depth: 0 },
  ]);
  expect(pgliteTokens("SeLeCt FrOm WhErE")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "WHERE", depth: 0 },
  ]);
  // $ alone is skipped; the following word is still tokenized
  expect(pgliteTokens("_private $field col$name")).toEqual([
    { word: "_PRIVATE", depth: 0 },
    { word: "FIELD", depth: 0 },
    { word: "COL$NAME", depth: 0 },
  ]);
  // $1 is a positional parameter, not a word or dollar quote
  expect(pgliteTokens("$1 $2")).toEqual([]);
  expect(pgliteTokens("SELECT $1, $2")).toEqual([{ word: "SELECT", depth: 0 }]);
  // $ inside a word is part of the word
  expect(pgliteTokens("foo$bar")).toEqual([{ word: "FOO$BAR", depth: 0 }]);
  expect(pgliteTokens("a1b2$3")).toEqual([{ word: "A1B2$3", depth: 0 }]);
});

test("pgliteTokens: single-quoted string literals", () => {
  expect(pgliteTokens("SELECT 'hello'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "HELLO", depth: 0, literal: true },
  ]);
  // Doubled quote escape: raw content preserves both quote characters
  expect(pgliteTokens("SELECT 'it''s'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "IT''S", depth: 0, literal: true },
  ]);
  // Empty string
  expect(pgliteTokens("''")).toEqual([{ word: "", depth: 0, literal: true }]);
  // String containing SQL keywords is a single literal token
  expect(pgliteTokens("SELECT 'COPY t FROM STDIN'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "COPY T FROM STDIN", depth: 0, literal: true },
  ]);
  // Unterminated string: the final character is dropped (slice(begin, at-1))
  expect(pgliteTokens("SELECT 'abc")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "AB", depth: 0, literal: true },
  ]);
  // Quote as the last character: empty literal
  expect(pgliteTokens("SELECT '")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "", depth: 0, literal: true },
  ]);
});

test("pgliteTokens: double-quoted identifiers", () => {
  expect(pgliteTokens('SELECT "myColumn" FROM "myTable"')).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "MYCOLUMN", depth: 0, literal: true },
    { word: "FROM", depth: 0 },
    { word: "MYTABLE", depth: 0, literal: true },
  ]);
  // Doubled double-quote: raw content preserves both characters
  expect(pgliteTokens('"a""b"')).toEqual([{ word: 'A""B', depth: 0, literal: true }]);
});

test("pgliteTokens: E'...' escape strings", () => {
  // E prefix is tokenized as a separate word, then the string uses backslash escapes
  expect(pgliteTokens("SELECT E'it\\'s'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "E", depth: 0 },
    { word: "IT\\'S", depth: 0, literal: true },
  ]);
  // Lowercase e prefix also enables escapes
  expect(pgliteTokens("SELECT e'it\\'s'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "E", depth: 0 },
    { word: "IT\\'S", depth: 0, literal: true },
  ]);
  // Without E prefix, backslash is literal and the quote after it closes the string
  expect(pgliteTokens("SELECT 'it\\'s'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "IT\\", depth: 0, literal: true },
    { word: "S", depth: 0 },
    { word: "", depth: 0, literal: true },
  ]);
  // Any word ending in E/e before a quote triggers escape mode (original behavior)
  expect(pgliteTokens("NAME'string'")).toEqual([
    { word: "NAME", depth: 0 },
    { word: "STRING", depth: 0, literal: true },
  ]);
  // E as a standalone word before a non-quote is not an escape prefix
  expect(pgliteTokens("SELECT E FROM t")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "E", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "T", depth: 0 },
  ]);
});

test("pgliteTokens: line comments", () => {
  expect(pgliteTokens("SELECT 1 -- comment\nFROM t")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "T", depth: 0 },
  ]);
  // Comment to end of input (no newline)
  expect(pgliteTokens("SELECT 1 -- trailing")).toEqual([{ word: "SELECT", depth: 0 }]);
  // CRLF line endings
  expect(pgliteTokens("SELECT 1 -- c\r\nFROM t")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "T", depth: 0 },
  ]);
  // -- inside a string is not a comment
  expect(pgliteTokens("SELECT '-- not comment'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "-- NOT COMMENT", depth: 0, literal: true },
  ]);
});

test("pgliteTokens: block comments with nesting", () => {
  expect(pgliteTokens("SELECT /* comment */ 1")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Nested block comments
  expect(pgliteTokens("SELECT /* outer /* inner */ still outer */ 1")).toEqual([
    { word: "SELECT", depth: 0 },
  ]);
  // Unterminated block comment consumes to end
  expect(pgliteTokens("SELECT /* unterminated")).toEqual([{ word: "SELECT", depth: 0 }]);
  // /* inside a string is not a comment
  expect(pgliteTokens("SELECT '/* not comment */'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "/* NOT COMMENT */", depth: 0, literal: true },
  ]);
});

test("pgliteTokens: dollar-quoted strings", () => {
  expect(pgliteTokens("SELECT $$body$$")).toEqual([{ word: "SELECT", depth: 0 }]);
  expect(pgliteTokens("SELECT $tag$body$tag$")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Dollar quote containing SQL keywords
  expect(pgliteTokens("SELECT $$COPY t FROM STDIN$$")).toEqual([{ word: "SELECT", depth: 0 }]);
  // DO block
  expect(pgliteTokens("DO $$ BEGIN PERFORM 1; END $$")).toEqual([{ word: "DO", depth: 0 }]);
  // Unterminated dollar quote consumes to end
  expect(pgliteTokens("SELECT $$unterminated")).toEqual([{ word: "SELECT", depth: 0 }]);
  expect(pgliteTokens("SELECT $tag$unterminated")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Tag must start with [a-z_]; $1$ is not a valid dollar quote tag
  expect(pgliteTokens("$1$not-a-tag$1$")).toEqual([
    { word: "NOT", depth: 0 },
    { word: "A", depth: 0 },
    { word: "TAG$1$", depth: 0 },
  ]);
});

test("pgliteTokens: COPY and DEALLOCATE detection inputs", () => {
  // These are the exact inputs copyInput and individualDeallocate rely on
  const copy = pgliteTokens("COPY t FROM STDIN");
  expect(copy[0]).toEqual({ word: "COPY", depth: 0 });
  expect(copy[2]).toEqual({ word: "FROM", depth: 0 });
  expect(copy[3]).toEqual({ word: "STDIN", depth: 0 });

  // COPY with options: FORMAT and BINARY are inside parens (depth 1)
  const copyBinary = pgliteTokens("COPY t FROM STDIN WITH (FORMAT binary)");
  expect(copyBinary.map((t) => t.word)).toEqual([
    "COPY",
    "T",
    "FROM",
    "STDIN",
    "WITH",
    "FORMAT",
    "BINARY",
  ]);
  expect(copyBinary[5].depth).toBe(1);
  expect(copyBinary[6].depth).toBe(1);

  // Comment before COPY
  const commented = pgliteTokens("/* import */ COPY t FROM STDIN");
  expect(commented[0]).toEqual({ word: "COPY", depth: 0 });

  // Multiple statements: numbers are not tokens
  const multi = pgliteTokens("SELECT 1; COPY t FROM STDIN");
  expect(multi.map((t) => t.word)).toEqual(["SELECT", ";", "COPY", "T", "FROM", "STDIN"]);

  // DEALLOCATE detection
  expect(pgliteTokens("DEALLOCATE ALL").map((t) => t.word)).toEqual(["DEALLOCATE", "ALL"]);
  expect(pgliteTokens("DEALLOCATE PREPARE named").map((t) => t.word)).toEqual([
    "DEALLOCATE",
    "PREPARE",
    "NAMED",
  ]);

  // COPY (SELECT ...) TO STDOUT: SELECT is inside parens
  const copySelect = pgliteTokens("COPY (SELECT 1) TO STDOUT");
  expect(copySelect.map((t) => t.word)).toEqual(["COPY", "SELECT", "TO", "STDOUT"]);
  expect(copySelect[1].depth).toBe(1);
});

test("pgliteTokens: depth tracking with parens inside and outside literals", () => {
  // Parens inside strings don't affect depth
  expect(pgliteTokens("SELECT '(not depth)'")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "(NOT DEPTH)", depth: 0, literal: true },
  ]);
  // Parens inside comments don't affect depth
  expect(pgliteTokens("SELECT /* ( */ 1")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Parens inside dollar quotes don't affect depth
  expect(pgliteTokens("SELECT $$($$")).toEqual([{ word: "SELECT", depth: 0 }]);
  // Nested parens increase depth
  expect(pgliteTokens("f((x))")).toEqual([
    { word: "F", depth: 0 },
    { word: "X", depth: 2 },
  ]);
  // Unbalanced close paren drives depth negative (original behavior)
  expect(pgliteTokens(");")).toEqual([{ word: ";", depth: -1 }]);
});

test("pgliteTokens: edge cases", () => {
  expect(pgliteTokens("")).toEqual([]);
  expect(pgliteTokens("   ")).toEqual([]);
  expect(pgliteTokens("\t\n\r\n")).toEqual([]);
  expect(pgliteTokens(";;;")).toEqual([
    { word: ";", depth: 0 },
    { word: ";", depth: 0 },
    { word: ";", depth: 0 },
  ]);
  expect(pgliteTokens("()()")).toEqual([]);
  expect(pgliteTokens(")")).toEqual([]);
  // Non-ASCII characters are skipped; ASCII letters around them are tokenized
  expect(pgliteTokens("SELECT héllo")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "H", depth: 0 },
    { word: "LLO", depth: 0 },
  ]);
  // Tab characters are skipped
  expect(pgliteTokens("SELECT\tFROM\tWHERE")).toEqual([
    { word: "SELECT", depth: 0 },
    { word: "FROM", depth: 0 },
    { word: "WHERE", depth: 0 },
  ]);
});

test("pgliteTokens: large input produces correct token count", () => {
  // A realistic large INSERT statement
  const rows = 1000;
  const parts: string[] = ["INSERT INTO t (id, name) VALUES "];
  for (let i = 0; i < rows; i++) {
    if (i > 0) parts.push(",");
    parts.push(`(${i},'name${i}')`);
  }
  const sql = `${parts.join("")};`;
  const tokens = pgliteTokens(sql);
  expect(tokens[0].word).toBe("INSERT");
  expect(tokens[1].word).toBe("INTO");
  expect(tokens[2].word).toBe("T");
  expect(tokens.at(-1)?.word).toBe(";");
  // Each row contributes one string literal
  const literals = tokens.filter((t) => t.literal);
  expect(literals.length).toBe(rows);
  expect(literals[0].word).toBe("NAME0");
  expect(literals[rows - 1].word).toBe(`NAME${rows - 1}`);
});
