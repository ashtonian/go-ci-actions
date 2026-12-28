'use strict';
// Go's path.Match, ported function for function from src/path/match.go
// (go1.27.5), over the UTF-8 bytes Go matches. A //go:embed pattern covers
// what path.Match says it covers, and Match's "*" gives way one byte at a
// time, so what follows it can match inside a character's encoding
// ("*??" matches a lone "€"): a translation into a RegExp over characters
// answers differently there.
//
// Copyright 2010 The Go Authors. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
//    * Redistributions of source code must retain the above copyright
// notice, this list of conditions and the following disclaimer.
//    * Redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer
// in the documentation and/or other materials provided with the
// distribution.
//    * Neither the name of Google LLC nor the names of its
// contributors may be used to endorse or promote products derived from
// this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
const STAR = 0x2a, QUESTION = 0x3f, OPEN = 0x5b, CLOSE = 0x5d, CARET = 0x5e, DASH = 0x2d, BACKSLASH = 0x5c, SLASH = 0x2f;
const RUNE_ERROR = 0xfffd;
const EMPTY = Buffer.alloc(0);

// Go's ErrBadPattern: the pattern is malformed.
class BadPattern extends Error {
  constructor() {
    super('syntax error in pattern');
    this.name = 'BadPattern';
  }
}

// utf8.DecodeRune: the first character of bytes and how many bytes encode
// it, or U+FFFD and 1 where no valid encoding starts (0 for no bytes).
function decodeRune(bytes) {
  if (bytes.length === 0) return [RUNE_ERROR, 0];
  const first = bytes[0];
  if (first < 0x80) return [first, 1];
  let size = 0, low = 0x80, high = 0xbf;
  if (first >= 0xc2 && first <= 0xdf) {
    size = 2;
  } else if (first >= 0xe0 && first <= 0xef) {
    size = 3;
    if (first === 0xe0) low = 0xa0;
    if (first === 0xed) high = 0x9f;
  } else if (first >= 0xf0 && first <= 0xf4) {
    size = 4;
    if (first === 0xf0) low = 0x90;
    if (first === 0xf4) high = 0x8f;
  }
  if (size === 0 || bytes.length < size) return [RUNE_ERROR, 1];
  let rune = first & (0xff >> (size + 1));
  for (let i = 1; i < size; i++) {
    const next = bytes[i];
    // Only the second byte's range depends on the first.
    if (next < (i === 1 ? low : 0x80) || next > (i === 1 ? high : 0xbf)) return [RUNE_ERROR, 1];
    rune = rune << 6 | next & 0x3f;
  }
  return [rune, size];
}

// scanChunk gets the next segment of pattern, which is a non-star string
// possibly preceded by a star.
function scanChunk(pattern) {
  let star = false;
  while (pattern.length > 0 && pattern[0] === STAR) {
    pattern = pattern.subarray(1);
    star = true;
  }
  let inrange = false;
  for (let i = 0; i < pattern.length; i++) {
    switch (pattern[i]) {
      case BACKSLASH:
        // Error check handled in matchChunk: bad pattern.
        if (i + 1 < pattern.length) i++;
        break;
      case OPEN:
        inrange = true;
        break;
      case CLOSE:
        inrange = false;
        break;
      case STAR:
        if (!inrange) return {star, chunk: pattern.subarray(0, i), rest: pattern.subarray(i)};
        break;
    }
  }
  return {star, chunk: pattern, rest: EMPTY};
}

// getEsc gets a possibly-escaped character from chunk, for a character class.
function getEsc(chunk) {
  if (chunk.length === 0 || chunk[0] === DASH || chunk[0] === CLOSE) throw new BadPattern();
  if (chunk[0] === BACKSLASH) {
    chunk = chunk.subarray(1);
    if (chunk.length === 0) throw new BadPattern();
  }
  const [rune, size] = decodeRune(chunk);
  if (rune === RUNE_ERROR && size === 1) throw new BadPattern();
  const rest = chunk.subarray(size);
  if (rest.length === 0) throw new BadPattern();
  return [rune, rest];
}

// matchChunk checks whether chunk matches the beginning of s. If so, it
// returns the remainder of s (after the match), and null if not. Chunk is all
// single-character operators: literals, char classes, and ?.
function matchChunk(chunk, s) {
  // failed records whether the match has failed. After the match fails, the
  // loop continues on processing chunk, checking that the pattern is
  // well-formed but no longer reading s.
  let failed = false;
  while (chunk.length > 0) {
    failed ||= s.length === 0;
    switch (chunk[0]) {
      case OPEN: {
        // Character class.
        let rune = 0;
        if (!failed) {
          const [decoded, size] = decodeRune(s);
          rune = decoded;
          s = s.subarray(size);
        }
        chunk = chunk.subarray(1);
        // Possibly negated.
        let negated = false;
        if (chunk.length > 0 && chunk[0] === CARET) {
          negated = true;
          chunk = chunk.subarray(1);
        }
        // Parse all ranges.
        let match = false, nrange = 0;
        for (;;) {
          if (chunk.length > 0 && chunk[0] === CLOSE && nrange > 0) {
            chunk = chunk.subarray(1);
            break;
          }
          let lo = 0, hi = 0;
          [lo, chunk] = getEsc(chunk);
          hi = lo;
          if (chunk[0] === DASH) [hi, chunk] = getEsc(chunk.subarray(1));
          match ||= lo <= rune && rune <= hi;
          nrange++;
        }
        failed ||= match === negated;
        break;
      }
      case QUESTION:
        if (!failed) {
          failed = s[0] === SLASH;
          const [, size] = decodeRune(s);
          s = s.subarray(size);
        }
        chunk = chunk.subarray(1);
        break;
      case BACKSLASH:
        chunk = chunk.subarray(1);
        if (chunk.length === 0) throw new BadPattern();
        // falls through
      default:
        if (!failed) {
          failed = chunk[0] !== s[0];
          s = s.subarray(1);
        }
        chunk = chunk.subarray(1);
    }
  }
  return failed ? null : s;
}

// Match reports whether name matches the shell pattern, all of it: "*"
// matches any sequence of non-/ characters, "?" any single non-/ character,
// "[...]" a character class and "\c" the character c. It throws BadPattern
// for a malformed pattern, which matching against "" always reaches.
function match(patternText, nameText) {
  let pattern = Buffer.from(patternText), name = Buffer.from(nameText);
  Pattern:
  while (pattern.length > 0) {
    const {star, chunk, rest} = scanChunk(pattern);
    pattern = rest;
    // Trailing * matches rest of string unless it has a /.
    if (star && chunk.length === 0) return !name.includes(SLASH);
    // Look for match at current position.
    const matched = matchChunk(chunk, name);
    // If we're the last chunk, make sure we've exhausted the name; otherwise
    // we'll give a false result even if we could still match using the star.
    if (matched !== null && (matched.length === 0 || pattern.length > 0)) {
      name = matched;
      continue;
    }
    if (star) {
      // Look for match skipping i+1 bytes. Cannot skip /.
      for (let i = 0; i < name.length && name[i] !== SLASH; i++) {
        const skipped = matchChunk(chunk, name.subarray(i + 1));
        if (skipped === null) continue;
        // If we're the last chunk, make sure we exhausted the name.
        if (pattern.length === 0 && skipped.length > 0) continue;
        name = skipped;
        continue Pattern;
      }
    }
    // Before returning false, check that the remainder of the pattern is
    // syntactically valid.
    while (pattern.length > 0) {
      const next = scanChunk(pattern);
      pattern = next.rest;
      matchChunk(next.chunk, EMPTY);
    }
    return false;
  }
  return name.length === 0;
}

module.exports = {BadPattern, match};
