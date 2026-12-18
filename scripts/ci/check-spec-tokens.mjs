#!/usr/bin/env node
/**
 * Verifies that Web, Apple, and Android source files stay aligned with `spec/tokens.json`.
 * Run locally via `npm run check:spec` and in CI on every PR touching code or `spec/`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Strips `// ...` and `/* ... *\/` comments from TS/JS/Kotlin/Swift code while preserving string literals,
 * so commented-out legacy constants cannot falsely satisfy token checks.
 */
export function stripCodeComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    // Preserve single-, double-, and backtick-quoted string literals verbatim.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < source.length) {
          out += source[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Removes nested `@media (...) { ... }` sub-blocks from a CSS block body so inner breakpoints cannot false-pass. */
function stripNestedMediaBlocks(body) {
  let out = '';
  const nestedRe = /@media\b[^{]*\{/g;
  let lastIndex = 0;
  let match;
  while ((match = nestedRe.exec(body)) !== null) {
    out += body.slice(lastIndex, match.index);
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < body.length && depth > 0) {
      if (body[i] === '{') depth++;
      else if (body[i] === '}') depth--;
      i++;
    }
    lastIndex = i;
    nestedRe.lastIndex = i;
  }
  return out + body.slice(lastIndex);
}

/**
 * Extracts the top-level bodies of all `@media <query> { ... }` blocks using balanced brace matching,
 * stripping CSS block comments and nested `@media` sub-blocks first.
 */
export function extractMediaBlocks(css, queryPattern) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  const headerRe = new RegExp(`@media\\s*\\(\\s*${queryPattern}\\s*\\)\\s*\\{`, 'g');
  let match;
  while ((match = headerRe.exec(stripped)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    const bodyStart = i;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth++;
      else if (stripped[i] === '}') depth--;
      i++;
    }
    if (depth === 0) blocks.push(stripNestedMediaBlocks(stripped.slice(bodyStart, i - 1)));
  }
  return blocks;
}

/**
 * Checks `tokens.json` self-consistency and verifies every platform file against `tokens` using `readFile(repoRelativePath)`.
 * Exported as a pure function so unit tests can assert drift detection on synthetic inputs.
 */
export function verifySpecTokens(tokens, readFile) {
  const failures = [];
  let totalChecks = 0;

  const { web, android } = tokens.breakpoints;
  const tallFrac = tokens.sheets.tallMenuHeightFraction;
  const feedbackOff = tokens.defaults.feedbackOff;

  // Validate `spec/tokens.json` self-consistency first so mis-edited tokens fail loudly.
  const checkToken = (description, ok) => {
    totalChecks++;
    if (!ok) failures.push(`spec/tokens.json: ${description}`);
  };
  checkToken(
    `web.phoneMaxPx (${web.phoneMaxPx}) must equal web.wideMinPx - 1 (${web.wideMinPx - 1})`,
    Number.isInteger(web.wideMinPx) && web.phoneMaxPx === web.wideMinPx - 1,
  );
  checkToken(
    `web.narrowMaxPx (${web.narrowMaxPx}) must be less than web.phoneMaxPx (${web.phoneMaxPx})`,
    Number.isInteger(web.narrowMaxPx) && web.narrowMaxPx > 0 && web.narrowMaxPx < web.phoneMaxPx,
  );
  checkToken(
    `android.wideMinDp (${android.wideMinDp}) must be a positive integer`,
    Number.isInteger(android.wideMinDp) && android.wideMinDp > 0,
  );
  checkToken(
    `sheets.tallMenuHeightFraction (${tallFrac}) must be in (0, 1]`,
    typeof tallFrac === 'number' && tallFrac > 0 && tallFrac <= 1,
  );
  checkToken(
    `defaults.feedbackOff (${feedbackOff}) must be boolean`,
    typeof feedbackOff === 'boolean',
  );

  const tallFracRe = String(tallFrac).replace('.', '\\.');
  const fileCache = new Map();

  const load = (file) => {
    if (!fileCache.has(file)) fileCache.set(file, readFile(file));
    return fileCache.get(file);
  };

  const check = (file, description, predicate, { stripComments = true } = {}) => {
    totalChecks++;
    let content;
    try {
      content = load(file);
    } catch (err) {
      failures.push(`${file}: could not read file (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    const target = stripComments ? stripCodeComments(content) : content;
    const ok = predicate instanceof RegExp ? predicate.test(target) : predicate(target);
    if (!ok) failures.push(`${file}: ${description}`);
  };

  // Web breakpoints
  check(
    'src/ui/pages/journal.tsx',
    `WIDE breakpoint must be min-width: ${web.wideMinPx}px`,
    new RegExp(`const\\s+WIDE\\s*=\\s*['"]\\(min-width:\\s*${web.wideMinPx}px\\)['"]`),
  );
  check(
    'src/ui/FeedbackButton.tsx',
    `wide media query must use min-width: ${web.wideMinPx}px`,
    new RegExp(`\\(min-width:\\s*${web.wideMinPx}px\\)`),
  );
  check(
    'src/ui/FilterPanel.tsx',
    `PHONE breakpoint must be max-width: ${web.phoneMaxPx}px`,
    new RegExp(`const\\s+PHONE\\s*=\\s*['"]\\(max-width:\\s*${web.phoneMaxPx}px\\)['"]`),
  );
  check(
    'src/ui/styles.css',
    `.vault-notify-btn must hide directly inside @media (max-width: ${web.phoneMaxPx}px) (matching FilterPanel PHONE)`,
    (css) => {
      const blocks = extractMediaBlocks(css, `max-width:\\s*${web.phoneMaxPx}px`);
      return blocks.some((body) => /\.vault-notify-btn\s*\{[^}]*display:\s*none\b/.test(body));
    },
    { stripComments: false },
  );
  check(
    'src/ui/pages/timeline.tsx',
    `NARROW_TIMELINE breakpoint must be max-width: ${web.narrowMaxPx}px`,
    new RegExp(`const\\s+NARROW_TIMELINE\\s*=\\s*['"]\\(max-width:\\s*${web.narrowMaxPx}px\\)['"]`),
  );

  // Android breakpoints
  check(
    'android/app/src/main/kotlin/dev/notesapp/app/Main.kt',
    `compact layout threshold must be ${android.wideMinDp}.dp`,
    new RegExp(`maxWidth\\s*<\\s*${android.wideMinDp}\\.dp`),
  );
  check(
    'android/app/src/main/kotlin/dev/notesapp/app/Settings.kt',
    `wide device check must use ${android.wideMinDp}dp`,
    new RegExp(`screenWidthDp\\s*>=\\s*${android.wideMinDp}\\b`),
  );

  // Sheet height cap across Apple and Android
  check(
    'android/app/src/main/kotlin/dev/notesapp/app/Sheet.kt',
    `cappedSheetHeight default fraction must be ${tallFrac}f`,
    new RegExp(`fraction:\\s*Float\\s*=\\s*${tallFracRe}f`),
  );
  check(
    'apple/Notes/FilterRow.swift',
    `tall SpaceMenu presentationDetents must use .fraction(${tallFrac})`,
    new RegExp(`presentationDetents\\([^\\n]*\\.fraction\\(${tallFracRe}\\)`),
  );

  // Shared default: feedback button off by default across all 3 platforms (both wide/phone on Web, prefs + state on Android)
  check(
    'src/ui/FeedbackButton.tsx',
    `default FeedbackPlace.off must be ${feedbackOff} for both wide and phone viewports`,
    new RegExp(
      `const\\s+start\\s*:\\s*FeedbackPlace\\s*=\\s*wide\\s*\\?\\s*\\{[^}]*\\boff:\\s*${feedbackOff}\\b[^}]*\\}\\s*:\\s*\\{[^}]*\\boff:\\s*${feedbackOff}\\b[^}]*\\}`,
    ),
  );
  check(
    'apple/Notes/Theme.swift',
    `default feedbackOff must be ${feedbackOff}`,
    new RegExp(`forKey:\\s*"feedbackOff"\\)\\s*as\\?\\s*Bool\\s*\\?\\?\\s*${feedbackOff}\\b`),
  );
  check(
    'android/app/src/main/kotlin/dev/notesapp/app/Settings.kt',
    `default feedbackOff pref must be ${feedbackOff}`,
    new RegExp(`getBoolean\\("feedbackOff",\\s*${feedbackOff}\\)`),
  );
  check(
    'android/app/src/main/kotlin/dev/notesapp/app/Settings.kt',
    `initial feedbackOff mutableStateOf must be ${feedbackOff}`,
    new RegExp(`var\\s+feedbackOff\\s+by\\s+mutableStateOf\\(${feedbackOff}\\)`),
  );

  return { totalChecks, failures };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const tokens = JSON.parse(readFileSync(resolve(ROOT, 'spec/tokens.json'), 'utf8'));
  const { totalChecks, failures } = verifySpecTokens(tokens, (file) => readFileSync(resolve(ROOT, file), 'utf8'));
  if (failures.length > 0) {
    console.error(`Spec token drift detected (${failures.length}/${totalChecks} check(s) failed):`);
    for (const f of failures) console.error(`  - ${f}`);
    console.error('Update the drifting platform file or update spec/tokens.json intentionally across all platforms.');
    process.exit(1);
  }
  console.log(`spec/tokens.json verified across Web, Apple, and Android (${totalChecks}/${totalChecks} checks passed).`);
}
