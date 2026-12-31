// Matching runs on a byte-exact latin1 view so invalid UTF-8 can't hide a value. Values and their
// base64/hex forms are also matched after decoding percent and JSON escapes and joining wrapped
// lines, so encoder choices don't matter. This catches accidental reflection, not a value a
// command deliberately transforms.

const MAX_PATTERN_BYTES = 16 * 1024 * 1024;
// Forge's thresholds: shorter or more repetitive values match ordinary output.
const MIN_SELECTIVE_BYTES = 8;
const MIN_SELECTIVE_DISTINCT_BYTES = 4;
const MIN_SELECTIVE_ENTROPY_BITS_PER_BYTE = 2.5;
// Aligned base64 below this many characters matches unrelated encoded text.
const MIN_ALIGNED_BASE64_CHARS = 8;
// Output that repeats values more often than this is withheld instead of redacted, so a
// degenerate stream can't tie up the server.
const MAX_MATCHES = 100_000;

export interface RedactionSecret {
  readonly label: string;
  readonly value: string;
}

export interface RedactedText {
  readonly text: string;
  readonly redacted: boolean;
}

export interface Redactor {
  readonly redact: (bytes: Uint8Array) => RedactedText;
}

interface Pattern {
  readonly latin1: string;
  readonly marker: string;
  readonly selective: boolean;
}

/** The output, or a transformed copy of it that maps each of its bytes back to output offsets. */
interface View {
  readonly text: string;
  readonly start: (index: number) => number;
  readonly end: (index: number) => number;
}

interface Match {
  readonly start: number;
  readonly end: number;
  readonly marker: string;
}

const entropyBitsPerByte = (bytes: Uint8Array): number => {
  const counts = new Uint32Array(256);
  for (const byte of bytes) counts[byte] = (counts[byte] ?? 0) + 1;
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const probability = count / bytes.byteLength;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
};

const isSelectivelyMatchable = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= MIN_SELECTIVE_BYTES &&
  new Set(bytes).size >= MIN_SELECTIVE_DISTINCT_BYTES &&
  entropyBitsPerByte(bytes) >= MIN_SELECTIVE_ENTROPY_BITS_PER_BYTE;

/**
 * The raw value plus the encodings no view below decodes. Base64 of a value
 * embedded in a larger blob depends on its offset, so the aligned part for
 * each of the three offsets is registered as well.
 */
const encodedVariants = (raw: Buffer): ReadonlyArray<Buffer> => {
  const variants = new Map<string, Buffer>();
  const add = (variant: Buffer) => {
    if (variant.byteLength > 0 && !variant.equals(raw)) {
      variants.set(variant.toString("latin1"), variant);
    }
  };
  const ascii = (text: string) => add(Buffer.from(text, "latin1"));
  const base64 = raw.toString("base64");
  const base64Url = raw.toString("base64url");
  ascii(base64);
  ascii(base64.replace(/=+$/, ""));
  ascii(base64Url);
  ascii(base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, "="));
  for (const shift of [0, 1, 2]) {
    const tail = raw.subarray(shift);
    const aligned = tail.subarray(0, tail.byteLength - (tail.byteLength % 3));
    const alignedBase64 = aligned.toString("base64");
    if (alignedBase64.length < MIN_ALIGNED_BASE64_CHARS) continue;
    ascii(alignedBase64);
    ascii(aligned.toString("base64url"));
  }
  const hex = raw.toString("hex");
  ascii(hex);
  ascii(hex.toUpperCase());
  // Form encoding writes a space as "+", which percent decoding leaves alone.
  if (raw.includes(0x20)) add(Buffer.from(raw.map((byte) => (byte === 0x20 ? 0x2b : byte))));
  return [...variants.values()];
};

const outputView = (text: string): View => ({
  text,
  start: (index) => index,
  end: (index) => index + 1,
});

/** Both passes use the same decoders. Only exact matching needs original offsets. */
const viewBuilder = (source: View, mapped: boolean) => {
  const capacity = source.text.length;
  const bytes = Buffer.allocUnsafe(capacity);
  const from = mapped ? new Uint32Array(capacity) : null;
  const to = mapped ? new Uint32Array(capacity) : null;
  let length = 0;
  const push = (byte: number, first: number, last: number) => {
    bytes[length] = byte;
    if (from && to) {
      from[length] = source.start(first);
      to[length] = source.end(last);
    }
    length += 1;
  };
  const copy = (start: number, end: number) => {
    if (start >= end) return;
    if (!mapped) {
      length += bytes.write(source.text.slice(start, end), length, "latin1");
      return;
    }
    for (let i = start; i < end; i++) push(source.text.charCodeAt(i), i, i);
  };
  return {
    push,
    copy,
    done: (start: number): View => {
      copy(start, capacity);
      const text = bytes.toString("latin1", 0, length);
      return from && to
        ? { text, start: (index) => from[index]!, end: (index) => to[index]! }
        : outputView(text);
    },
  };
};

const isBase64Character = (code: number) =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0x2b ||
  code === 0x2f ||
  code === 0x3d ||
  code === 0x2d ||
  code === 0x5f;

/** The index past a line break and the indentation after it, or -1 when none starts at `index`. */
const lineBreakEnd = (text: string, index: number): number => {
  let end = index;
  if (text.charCodeAt(end) === 0x0d) end += 1;
  if (text.charCodeAt(end) !== 0x0a) return -1;
  end += 1;
  while (text.charCodeAt(end) === 0x20 || text.charCodeAt(end) === 0x09) end += 1;
  return end;
};

/** GNU base64 wraps at 76 columns, PEM and OpenSSL at 64, some tools with CRLF or indentation. */
const joinWrappedLines = (source: View, mapped: boolean): View | null => {
  const { text } = source;
  let view: ReturnType<typeof viewBuilder> | undefined;
  let start = 0;
  for (let lf = text.indexOf("\n"); lf !== -1; lf = text.indexOf("\n", lf + 1)) {
    const index = text.charCodeAt(lf - 1) === 0x0d ? lf - 1 : lf;
    if (!isBase64Character(text.charCodeAt(index - 1))) continue;
    const end = lineBreakEnd(text, index);
    if (!isBase64Character(text.charCodeAt(end))) continue;
    view ??= viewBuilder(source, mapped);
    view.copy(start, index);
    start = end;
  }
  return view?.done(start) ?? null;
};

const hexDigit = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
};

const decodePercentEscapes = (source: View, mapped: boolean): View | null => {
  const { text } = source;
  if (!text.includes("%")) return null;
  const view = viewBuilder(source, mapped);
  let start = 0;
  for (let index = text.indexOf("%"); index !== -1; index = text.indexOf("%", index + 1)) {
    const high = hexDigit(text.charCodeAt(index + 1));
    const low = high === -1 ? -1 : hexDigit(text.charCodeAt(index + 2));
    if (low === -1) continue;
    view.copy(start, index);
    view.push(high * 16 + low, index, index + 2);
    start = index + 3;
  }
  return start === 0 ? null : view.done(start);
};

const JSON_SHORT_ESCAPES: ReadonlyMap<string, number> = new Map([
  ['"', 0x22],
  ["\\", 0x5c],
  ["/", 0x2f],
  ["b", 0x08],
  ["f", 0x0c],
  ["n", 0x0a],
  ["r", 0x0d],
  ["t", 0x09],
]);

const hexCodeUnit = (text: string, index: number): number => {
  let value = 0;
  for (let offset = 0; offset < 4; offset += 1) {
    const digit = hexDigit(text.charCodeAt(index + offset));
    if (digit === -1) return -1;
    value = value * 16 + digit;
  }
  return value;
};

/** Decodes `\uXXXX` escapes to UTF-8, which is how the raw value appears in the latin1 view. */
const decodeJsonEscapes = (source: View, mapped: boolean): View | null => {
  const { text } = source;
  if (!text.includes("\\")) return null;
  const view = viewBuilder(source, mapped);
  let start = 0;
  for (let index = text.indexOf("\\"); index !== -1; index = text.indexOf("\\", index + 1)) {
    const short = JSON_SHORT_ESCAPES.get(text.charAt(index + 1));
    if (short !== undefined) {
      view.copy(start, index);
      view.push(short, index, index + 1);
      start = index + 2;
      index += 1;
      continue;
    }
    let codePoint = text.charAt(index + 1) === "u" ? hexCodeUnit(text, index + 2) : -1;
    if (codePoint !== -1) {
      let end = index + 6;
      const low = text.startsWith("\\u", end) ? hexCodeUnit(text, end + 2) : -1;
      if (codePoint >= 0xd800 && codePoint <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        end += 6;
      }
      view.copy(start, index);
      for (const byte of Buffer.from(String.fromCodePoint(codePoint), "utf8")) {
        view.push(byte, index, end - 1);
      }
      start = end;
      index = end - 1;
      continue;
    }
  }
  return start === 0 ? null : view.done(start);
};

/** False when the output holds more matches than are worth replacing one by one. */
const collectMatches = (
  view: View,
  patterns: ReadonlyArray<Pattern>,
  matches: Array<Match>,
): boolean => {
  for (const pattern of patterns) {
    // Two copies of a value overlap only if it repeats itself, so a search resumes past a match.
    for (
      let at = view.text.indexOf(pattern.latin1);
      at !== -1;
      at = view.text.indexOf(pattern.latin1, at + pattern.latin1.length)
    ) {
      matches.push({
        start: view.start(at),
        end: view.end(at + pattern.latin1.length - 1),
        marker: pattern.marker,
      });
      if (matches.length > MAX_MATCHES) return false;
    }
  }
  return true;
};

/** Replaces matched output ranges, merging overlaps so no part of a longer match shows. */
const replaceMatches = (output: string, matches: Array<Match>): string => {
  matches.sort((left, right) => left.start - right.start || right.end - left.end);
  const pieces: Array<string> = [];
  let cursor = 0;
  let current: { start: number; end: number; marker: string } | null = null;
  for (const match of matches) {
    if (current !== null && match.start < current.end) {
      current.end = Math.max(current.end, match.end);
      continue;
    }
    if (current !== null) {
      pieces.push(output.slice(cursor, current.start), current.marker);
      cursor = current.end;
    }
    current = { ...match };
  }
  if (current !== null) {
    pieces.push(output.slice(cursor, current.start), current.marker);
    cursor = current.end;
  }
  pieces.push(output.slice(cursor));
  return pieces.join("");
};

export const withheldNotice = (label: string) =>
  `[output withheld: it contained the value of ${label}, which is too short or simple to redact safely]`;

export const REPEATED_NOTICE = "[output withheld: it repeated secret values too often to redact]";

const viewsOf = (original: View, mapped: boolean) => {
  const decoded = [
    original,
    decodePercentEscapes(original, mapped),
    decodeJsonEscapes(original, mapped),
  ].filter((view) => view !== null);
  // Wrapped base64 also arrives escaped inside JSON strings and form bodies.
  return [
    ...decoded,
    ...decoded.map((view) => joinWrappedLines(view, mapped)).filter((view) => view !== null),
  ];
};

// Wu-Manber over equal-length prefixes. Each hash keeps the smallest safe
// shift across all prefixes. Collisions only shorten a shift or add candidates.
const block = (text: string, end: number) =>
  ((text.charCodeAt(end - 2) * 257 + text.charCodeAt(end - 1)) * 257 + text.charCodeAt(end)) &
  0xffff;

const makePrefilter = (patterns: ReadonlyArray<Pattern>) => {
  const short: string[] = [];
  const long: string[] = [];
  let width = 64;
  for (const { latin1 } of patterns) {
    if (latin1.length < 8) short.push(latin1);
    else {
      long.push(latin1);
      width = Math.min(width, latin1.length);
    }
  }
  const shifts = new Uint8Array(65536).fill(width - 2);
  const candidates = new Map<number, string[]>();
  for (const word of long) {
    for (let i = 2; i < width; i++) {
      const hash = block(word, i);
      const shift = width - 1 - i;
      if (shift < shifts[hash]!) shifts[hash] = shift;
      if (shift === 0) {
        const bucket = candidates.get(hash) ?? [];
        bucket.push(word.slice(0, width));
        candidates.set(hash, bucket);
      }
    }
  }
  return ({ text }: View) => {
    for (const word of short) if (text.includes(word)) return true;
    if (long.length === 0) return false;
    for (let end = width - 1; end < text.length;) {
      const hash = block(text, end);
      const shift = shifts[hash]!;
      if (shift > 0) {
        end += shift;
        continue;
      }
      // Bound work even for repetitive values or many colliding prefixes.
      const bucket = candidates.get(hash)!;
      if (bucket.length > 8) return true;
      for (const word of bucket) {
        if (text.startsWith(word, end + 1 - width)) return true;
      }
      end++;
    }
    return false;
  };
};

/** Exact mode is the differential test oracle. */
export const makeExactRedactor = (secrets: ReadonlyArray<RedactionSecret>) =>
  buildRedactor(secrets, false);

/** Null when the values would need more than the matching budget. */
export const makeRedactor = (secrets: ReadonlyArray<RedactionSecret>) =>
  buildRedactor(secrets, true);

const buildRedactor = (secrets: ReadonlyArray<RedactionSecret>, fast: boolean): Redactor | null => {
  const patterns: Array<Pattern> = [];
  const seen = new Set<string>();
  let patternBytes = 0;
  for (const secret of secrets) {
    const raw = Buffer.from(secret.value, "utf8");
    if (raw.byteLength === 0) continue;
    const selective = isSelectivelyMatchable(raw);
    const marker = selective ? `[redacted:${secret.label}]` : withheldNotice(secret.label);
    for (const variant of [raw, ...encodedVariants(raw)]) {
      const latin1 = variant.toString("latin1");
      if (seen.has(latin1)) continue;
      seen.add(latin1);
      patternBytes += variant.byteLength;
      if (patternBytes > MAX_PATTERN_BYTES) return null;
      patterns.push({ latin1, marker, selective });
    }
  }
  const lowEntropy = patterns.filter((pattern) => !pattern.selective);
  const selective = patterns.filter((pattern) => pattern.selective);

  let prefilter: ReturnType<typeof makePrefilter> | undefined;
  return {
    redact: (bytes) => {
      const buffer = Buffer.from(bytes);
      const output = buffer.toString("latin1");
      const original = outputView(output);
      if (fast && bytes.length >= 1024) {
        prefilter ??= makePrefilter(patterns);
        if (!viewsOf(original, false).some(prefilter)) {
          return { text: buffer.toString("utf8"), redacted: false };
        }
      }
      const views = viewsOf(original, true);
      // Replacing a short value in place would show where it occurs and how long it is.
      const withheld = lowEntropy.find((pattern) =>
        views.some((view) => view.text.includes(pattern.latin1)),
      );
      if (withheld) return { text: withheld.marker, redacted: true };
      const matches: Array<Match> = [];
      for (const view of views) {
        if (!collectMatches(view, selective, matches)) {
          return { text: REPEATED_NOTICE, redacted: true };
        }
      }
      const text = matches.length === 0 ? output : replaceMatches(output, matches);
      return { text: Buffer.from(text, "latin1").toString("utf8"), redacted: matches.length > 0 };
    },
  };
};
