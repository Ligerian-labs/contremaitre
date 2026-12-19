import type { PGlite } from "@electric-sql/pglite";
import { pglitePackets } from "./pglite-protocol.js";

// Sticky regexes match at lastIndex without slicing the input string.
// The original used sql.slice(at).match(/^.../i) which allocated a substring
// and re-dispatched the regex at every character position.
const dollarQuotePattern = /\$(?:[a-z_][a-z_0-9]*)?\$/iy;
const wordPattern = /[a-z_][a-z_0-9$]*/iy;

const CHAR_DQ = 34;
const CHAR_DOLLAR = 36;
const CHAR_SQ = 39;
const CHAR_LPAREN = 40;
const CHAR_RPAREN = 41;
const CHAR_ASTERISK = 42;
const CHAR_DASH = 45;
const CHAR_SLASH = 47;
const CHAR_SEMICOLON = 59;
const CHAR_BACKSLASH = 92;
const CHAR_UNDERSCORE = 95;
const CHAR_a = 97;
const CHAR_e = 101;
const CHAR_z = 122;

// Recognize SQL keywords only outside quoted strings/identifiers and comments.
export function pgliteTokens(sql: string): { word: string; depth: number; literal?: boolean }[] {
  const result: { word: string; depth: number; literal?: boolean }[] = [];
  let depth = 0;
  const length = sql.length;
  for (let at = 0; at < length; ) {
    const code = sql.charCodeAt(at);
    // Line comment: --
    if (code === CHAR_DASH && sql.charCodeAt(at + 1) === CHAR_DASH) {
      const end = sql.indexOf("\n", at);
      at = end < 0 ? length : end + 1;
      continue;
    }
    // Block comment: /* ... */ with nesting
    if (code === CHAR_SLASH && sql.charCodeAt(at + 1) === CHAR_ASTERISK) {
      let nesting = 1;
      at += 2;
      while (at < length && nesting) {
        const current = sql.charCodeAt(at);
        if (current === CHAR_SLASH && sql.charCodeAt(at + 1) === CHAR_ASTERISK) {
          nesting++;
          at += 2;
        } else if (current === CHAR_ASTERISK && sql.charCodeAt(at + 1) === CHAR_SLASH) {
          nesting--;
          at += 2;
        } else at++;
      }
      continue;
    }
    // Quoted string or identifier: '...' or "..."
    if (code === CHAR_SQ || code === CHAR_DQ) {
      const escapes = code === CHAR_SQ && at > 0 && (sql.charCodeAt(at - 1) | 32) === CHAR_e;
      const begin = ++at;
      while (at < length) {
        const current = sql.charCodeAt(at);
        if (escapes && current === CHAR_BACKSLASH) {
          at += 2;
          continue;
        }
        at++;
        if (current === code) {
          if (sql.charCodeAt(at) === code) at++;
          else break;
        }
      }
      result.push({ word: sql.slice(begin, at - 1).toUpperCase(), depth, literal: true });
      continue;
    }
    // Dollar-quoted string: $$...$$ or $tag$...$tag$
    if (code === CHAR_DOLLAR) {
      dollarQuotePattern.lastIndex = at;
      const dollar = dollarQuotePattern.exec(sql)?.[0];
      if (dollar) {
        const end = sql.indexOf(dollar, at + dollar.length);
        at = end < 0 ? length : end + dollar.length;
        continue;
      }
    }
    // Word: [a-zA-Z_][a-zA-Z_0-9$]*
    if (code === CHAR_UNDERSCORE || ((code | 32) >= CHAR_a && (code | 32) <= CHAR_z)) {
      wordPattern.lastIndex = at;
      const word = wordPattern.exec(sql)?.[0];
      if (word) {
        result.push({ word: word.toUpperCase(), depth });
        at += word.length;
        continue;
      }
    }
    if (code === CHAR_LPAREN) depth++;
    else if (code === CHAR_RPAREN) depth--;
    else if (code === CHAR_SEMICOLON) result.push({ word: ";", depth });
    at++;
  }
  return result;
}
function copyInput(sql: string): { binary: boolean; single: boolean } | undefined {
  const words = pgliteTokens(sql);
  let copying = false;
  let first = true;
  let found = -1;
  for (let at = 0; at < words.length; at++) {
    const token = words[at];
    if (token.depth || token.literal) continue;
    if (token.word === ";") {
      copying = false;
      first = true;
      continue;
    }
    if (first) {
      copying = token.word === "COPY";
      first = false;
    }
    if (
      copying &&
      token.word === "FROM" &&
      words[at + 1]?.word === "STDIN" &&
      !words[at + 1].literal
    ) {
      found = at;
      break;
    }
  }
  if (found < 0) return;
  return {
    binary:
      (words[1]?.word === "BINARY" && !words[1].literal) ||
      words
        .slice(found + 2)
        .some(
          (token, index) =>
            token.word === "BINARY" &&
            (!token.literal || words[found + 1 + index]?.word === "FORMAT"),
        ),
    single:
      words[0]?.word === "COPY" &&
      !words.slice(0, -1).some((token) => token.word === ";" && !token.depth),
  };
}
/** PGlite reads COPY input synchronously: give it the complete wire exchange at once. */
export function bufferPgliteCopy(db: PGlite): {
  abort(): void;
  readonly waitingForSync: boolean;
  readonly discardingInput: boolean;
} {
  const execute = db.execProtocolRawStream.bind(db);
  let input: Uint8Array[] = [];
  let size = 0;
  let readyAfterSync: Uint8Array | undefined;
  let discardCopy = false;
  let backendNeedsSync = false;
  const abort = () => {
    input = [];
    size = 0;
    readyAfterSync = undefined;
    discardCopy = false;
    backendNeedsSync = false;
  };
  // Let Postgres raise the error: this also marks an explicit transaction failed.
  const reject = async (
    code: string,
    text: string,
    options: Parameters<typeof execute>[1],
    extended = false,
  ) => {
    const sql = Buffer.from(
      `DO $cm$ BEGIN RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = '${text}'; END $cm$;\0`,
    );
    const query = Buffer.alloc(sql.length + 5);
    query[0] = 81;
    query.writeInt32BE(sql.length + 4, 1);
    sql.copy(query, 5);
    const chunks: Uint8Array[] = [];
    await execute(query, { ...options, onRawData: (bytes) => chunks.push(bytes.slice()) });
    {
      const response = Buffer.concat(chunks);
      for (let at = 0; at < response.length; ) {
        const end = at + 1 + response.readInt32BE(at + 1);
        if (extended && response[at] === 90) readyAfterSync = response.subarray(at, end).slice();
        else options.onRawData(response.subarray(at, end));
        at = end;
      }
    }
  };
  db.execProtocolRawStream = async (message, options) => {
    if (discardCopy) {
      if (message[0] === 100) return;
      discardCopy = false;
      if (message[0] === 99 || message[0] === 102) return;
    }
    if (readyAfterSync) {
      if (message[0] === 83) {
        const ready = readyAfterSync;
        readyAfterSync = undefined;
        if (backendNeedsSync) {
          backendNeedsSync = false;
          await execute(message, options);
        } else options.onRawData(ready);
      }
      return;
    }
    if (!input.length && (message[0] === 81 || message[0] === 80)) {
      const start = message[0] === 80 ? message.indexOf(0, 5) + 1 : 5;
      const end = message.indexOf(0, start);
      const sql = new TextDecoder().decode(message.subarray(start, end));
      const copy = copyInput(sql);
      if (copy) {
        if (message[0] === 80 || !copy.single) {
          await reject(
            "0A000",
            "PGlite COPY input requires a single simple-query COPY statement",
            options,
            message[0] === 80,
          );
          return;
        }
        input.push(message.slice());
        size = message.length;
        // All columns use the overall format; input bytes are opaque to the relay.
        options.onRawData(new Uint8Array([71, 0, 0, 0, 7, copy.binary ? 1 : 0, 0, 0]));
        return;
      }
    }
    if (!input.length) {
      if (![80, 66, 68, 69].includes(message[0])) return execute(message, options);
      let failed = false;
      const frames = pglitePackets(
        (packet) => {
          if (packet[0] === 69) failed = true;
          // Include Execute-time errors without retaining SELECT/COPY results.
          if (failed && packet[0] === 90) {
            readyAfterSync = packet;
            backendNeedsSync = true;
          } else options.onRawData(packet);
        },
        undefined,
        options.onRawData,
      );
      await execute(message, { ...options, onRawData: frames.data });
      frames.finish();
      return;
    }
    input.push(message.slice());
    size += message.length;
    if (size > 64 * 1024 * 1024) {
      abort();
      discardCopy = message[0] === 100;
      await reject("54000", "PGlite COPY input exceeds 64 MiB", options);
      return;
    }
    if (message[0] === 100) return; // CopyData
    if (message[0] !== 99 && message[0] !== 102) {
      abort();
      throw new Error("Expected CopyData, CopyDone or CopyFail during PGlite COPY input");
    }
    const batch = new Uint8Array(size);
    let offset = 0;
    for (const part of input) {
      batch.set(part, offset);
      offset += part.length;
    }
    abort();
    const output: Uint8Array[] = [];
    await execute(batch, { ...options, onRawData: (bytes) => output.push(bytes.slice()) });
    const response = Buffer.concat(output);
    // The client already received CopyInResponse before it supplied its data.
    for (let at = 0; at < response.length; ) {
      const end = at + 1 + response.readInt32BE(at + 1);
      if (response[at] !== 71) options.onRawData(response.subarray(at, end));
      at = end;
    }
  };
  return {
    abort,
    get waitingForSync() {
      return readyAfterSync !== undefined;
    },
    get discardingInput() {
      return discardCopy;
    },
  };
}
