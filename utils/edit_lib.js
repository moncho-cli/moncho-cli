import { EditError } from './edit-error.js';
import {
  MAX_CANDIDATES,
  CANDIDATE_FLOOR,
  MIN_CANDIDATES,
  splitLines,
  lineOfIndex,
  similarity,
  nearestCandidates,
  diagnoseMiss,
  sourceExcerpt,
} from './edit-miss.js';
import { repairSearch, whitespaceCandidates } from './edit-repair.js';
import { excerptAtLine } from './edit-miss.js';

/**
 * Exact, literal text replacement — the editing primitive behind `edit_file`
 * (`docs/agent/line-edits`).
 *
 * It exists because of a measured failure mode, not a preference. Across the recorded
 * sessions, every `patch_file` failure was one of two things: `INVALID_PATCH_LINE` (a
 * hunk body line with a missing or wrong prefix) or `HUNK_COUNT_MISMATCH` (the `@@ -N,M`
 * counts disagreeing with the body). Both are *bookkeeping about the diff format*, not a
 * disagreement about the file, and the real context mismatch (`HUNK_MISMATCH`) was
 * roughly a tenth as common. A search/replace pair has no counts to get wrong and no
 * per-line prefixes, so it removes the two classes that dominated.
 *
 * Everything here is **pure**: text in, text out. The file I/O, the sandbox and the
 * atomic verified write belong to `tools/edit_file.js`, and the *why it did not match*
 * diagnostics to `utils/edit-miss.js`, which keeps this module to one job. The two
 * shared types — `EditError` and the diagnostics — are re-exported so a caller needs
 * only this entry point.
 *
 * Three decisions worth naming:
 *
 *  - **the search is literal, never a pattern.** The text a model supplies is source
 *    code, and source code is full of `*`, `(`, `[` and `$`. Treating the search as a
 *    regular expression would silently match something else — so this uses
 *    `String#indexOf` and says so in the error guidance.
 *  - **an ambiguous search is refused, not guessed.** Matching more than once is reported
 *    with every line it matched and the instruction to quote more context (or to pass
 *    `all: true` deliberately). Guessing "probably the first one" is how an edit lands in
 *    the wrong function.
 *  - **a CRLF file is matched as if it were LF.** A model types `\n`; a file written on
 *    Windows has `\r\n`, and a byte-exact search would never match. The file's own line
 *    endings are detected and restored, so the bytes on disk keep their CRLF.
 */

export { EditError } from './edit-error.js';
export {
  MAX_CANDIDATES,
  CANDIDATE_FLOOR,
  MIN_CANDIDATES,
  splitLines,
  lineOfIndex,
  similarity,
  nearestCandidates,
  diagnoseMiss,
  sourceExcerpt,
} from './edit-miss.js';
export { repairSearch, whitespaceCandidates, REPAIR_RULES } from './edit-repair.js';

/** How many edits one call may carry. A larger batch is a rewrite, not an edit. */
export const MAX_EDITS = 50;

/**
 * Every index at which `needle` occurs in `haystack`, as `{ index, line }`.
 *
 * Non-overlapping, left to right — the same convention every replace-all uses, so two
 * edits can never fight over the same bytes.
 */
export function occurrences(haystack, needle) {
  const source = String(haystack ?? '');
  const target = String(needle ?? '');
  if (target === '') return [];
  const found = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(target, from);
    if (at === -1) return found;
    found.push({ index: at, line: lineOfIndex(source, at) });
    from = at + target.length;
  }
}

/**
 * Apply one `{ search, replace, all }` edit to `content`, in memory.
 *
 * @returns {{content: string, replacements: number, lines: number[]}}
 * @throws {EditError} `EMPTY_SEARCH`, `NO_CHANGES`, `SEARCH_NOT_FOUND`, `SEARCH_NOT_UNIQUE`
 */
export function applyOne(content, edit = {}, batchContext = null) {
  const source = String(content ?? '');
  const search = edit.search;
  const replace = edit.replace;

  if (typeof search !== 'string' || search === '') {
    throw new EditError(
      'EMPTY_SEARCH',
      'Every edit needs a non-empty "search" string: the exact text to find.',
    );
  }
  if (typeof replace !== 'string') {
    throw new EditError('INVALID_ARGUMENTS', 'Every edit needs a "replace" string (use "" to delete the text).');
  }
  if (search === replace) {
    // The identical pair is almost never a mistake about the edit: it is the model
    // asserting text it believes is already there (or re-asserting a change it made).
    // Saying which is the difference between one call and a guessing loop.
    const already = occurrences(source, search);
    // Inside a batch the refusal must not read as "carry on": the batch is all-or-nothing,
    // so the edits after this one never ran and nothing was written.
    const inBatch = batchContext !== null;
    const batchNote = inBatch
      ? ` This edit was edit ${batchContext.index + 1} of ${batchContext.total}, so the batch was rejected: 0 of ${batchContext.total} edits applied, and the file is unchanged.`
      : '';
    throw new EditError(
      'NO_CHANGES',
      already.length > 0
        ? `The "search" and "replace" strings are identical, and the text already appears in the file at line ${already[0].line}${already.length > 1 ? ` (${already.length} places)` : ''}: the change is already applied.${batchNote}`
        : `The "search" and "replace" strings are identical, and the text is not in the file at all: the change was never applied.${batchNote}`,
      {
        guidance: inBatch
          ? 'The whole batch was rejected and nothing was written. Fix or drop this edit and resend the batch — the other edits still need to land.'
          : already.length > 0
            ? 'Nothing to change: the text is already there. Move on, or edit a different part of the text if this was meant to alter it.'
            : 'If the text should be added, make "search" the text that precedes or follows it and "replace" the two together; do not resend this pair.',
        ...(already.length > 0
          ? {
              occurrences: already.map((entry) => ({ line: entry.line })),
              // The bytes around the occurrence, so composing the next call needs no
              // re-read: the same evidence a SEARCH_NOT_FOUND carries, under the same names.
              ...(excerptAtLine(source, already[0].line)
                ? ((excerpt) => ({
                    source: excerpt.lines,
                    sourceNote: excerpt.note,
                    sourceFrom: excerpt.from,
                    sourceTo: excerpt.to,
                  }))(excerptAtLine(source, already[0].line))
                : {}),
            }
          : {}),
      },
    );
  }

  let found = occurrences(source, search);
  // A search that missed *only on formatting* is repaired once, deterministically, before
  // anything is refused (utils/edit-repair.js). The repair only ever normalises line-edge
  // whitespace and line endings, never the interior of a line, and it returns null when
  // more than one block matches — in which case the refusal below reports the ambiguity.
  let repaired = null;
  if (found.length === 0) {
    repaired = repairSearch(source, search);
    if (repaired) found = occurrences(source, repaired.search);
  }
  if (found.length === 0) {
    const ambiguity = whitespaceCandidates(source, search);
    const candidates = nearestCandidates(source, search);
    const diagnosis = diagnoseMiss(source, search);
    const excerpt = sourceExcerpt(source, search);
    throw new EditError(
      'SEARCH_NOT_FOUND',
      'The "search" text does not appear in the file.',
      {
        candidates,
        ...(diagnosis ? { hint: diagnosis } : {}),
        ...(excerpt ? { source: excerpt.lines, sourceNote: excerpt.note, sourceFrom: excerpt.from, sourceTo: excerpt.to } : {}),
        // Whitespace-only near matches are reported separately: they are not a repair the
        // engine refuses, they are a repair it will not choose between. Quoting more of the
        // surrounding text makes it exactly one, and then the repair applies.
        ...(ambiguity.length > 1
          ? {
              whitespaceMatches: ambiguity.map((start) => ({ line: start + 1 })),
              hint: `the text matches on line-edge whitespace alone at ${ambiguity.length} places, so repairing it would be a guess: quote more surrounding text`,
            }
          : {}),
        // Handing the bytes back only pays off if the caller stops guessing: a retry of
        // the same search spends a call to be told what this answer already said.
        retry: 'do not retry this search text unchanged',
        guidance: 'The source above is what is on disk now: build the next call from those bytes, not from the text this search came from. read_file is only needed for a region this excerpt does not show.',
      },
    );
  }

  const all = edit.all === true;
  if (found.length > 1 && !all) {
    throw new EditError(
      'SEARCH_NOT_UNIQUE',
      `The "search" text appears ${found.length} times, so it is ambiguous.`,
      {
        occurrences: found.map((entry) => ({ line: entry.line })),
        guidance:
          'Quote more of the surrounding text so the search is unique, or pass "all": true to replace every occurrence.',
      },
    );
  }

  const targets = all ? found : [found[0]];
  // The bytes that really matched: after a repair they are the file's own, not the search
  // the caller wrote, so the slice must advance by *their* length.
  const matchedText = repaired ? repaired.search : search;
  let out = '';
  let cursor = 0;
  for (const target of targets) {
    out += source.slice(cursor, target.index) + replace;
    cursor = target.index + matchedText.length;
  }
  out += source.slice(cursor);

  return {
    content: out,
    replacements: targets.length,
    lines: targets.map((entry) => entry.line),
    // Present only when the edit landed because of a repair, so a caller can say so.
    ...(repaired
      ? { repaired: { rule: repaired.rule, note: repaired.note, line: repaired.line } }
      : {}),
  };
}

/**
 * Apply `edits` in order, all or nothing.
 *
 * Each edit is matched against the result of the previous one, so a later edit sees the
 * earlier replacement — which is what "in order" has to mean. Nothing is written until
 * every edit has succeeded, so a batch that fails on the third edit leaves the file
 * exactly as it was.
 *
 * A file whose line endings are CRLF and whose search text carries none is matched as if
 * it were LF; the CRLF is restored in the result, so the bytes on disk keep their endings.
 *
 * @returns {{content: string, crlf: boolean, report: object[]}}
 */
export function applyEditsToText(content, edits = []) {
  const raw = String(content ?? '');
  const list = Array.isArray(edits) ? edits : [];
  if (list.length === 0) {
    throw new EditError('INVALID_ARGUMENTS', 'Supply at least one edit.');
  }
  if (list.length > MAX_EDITS) {
    throw new EditError(
      'TOO_MANY_EDITS',
      `One call may carry at most ${MAX_EDITS} edits, and this one carries ${list.length}.`,
      { guidance: 'Split the change across several edit_file calls, or use write_file for a wholesale rewrite.' },
    );
  }

  // Only normalise when the file really is CRLF and the caller typed LF: a search that
  // already carries \r\n is matched byte-for-byte against the file as it is.
  const anySearchHasCrlf = list.some((edit) => String(edit?.search ?? '').includes('\r\n'));
  const crlf = !anySearchHasCrlf && raw.includes('\r\n');
  const work = crlf ? raw.replace(/\r\n/g, '\n') : raw;

  let out = work;
  const report = [];
  list.forEach((edit, index) => {
    let result;
      try {
        // Batch context only when there really is a batch: a top-level search/replace pair
        // is wrapped into a one-element list, and "the batch was rejected" is nonsense for it.
        result = applyOne(out, edit, list.length > 1 ? { index, total: list.length } : null);
      } catch (error) {
      if (error instanceof EditError && list.length > 1) {
        // Name which edit of the batch failed, so the caller knows where it got to.
        error.details = { ...error.details, editIndex: index + 1, editsInBatch: list.length };
      }
      throw error;
    }
    out = result.content;
    report.push({
      editIndex: index + 1,
      replacements: result.replacements,
      lines: result.lines,
      ...(result.repaired ? { repaired: result.repaired } : {}),
    });
  });

  return {
    // The file's own endings win: collapse any CRLF the replacement introduced before
    // restoring the ones the file already had, so a \r in the replacement cannot double.
    content: crlf ? out.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : out,
    crlf,
    report,
  };
}
