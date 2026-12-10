/**
 * Parser and writer for AI-DLC `<stage>-questions.md` files.
 *
 * Format (core stage-protocol, "Tri-Mode System"):
 *
 *   ## Q3. [Developer] Question text (select all that apply)
 *   Optional context paragraphs...
 *   - A. First option
 *   - B. Second option
 *   - X. Other (please specify)
 *   [Answer]:
 *
 * - Multi-select questions say "(select all that apply)"; answers are "A, C".
 * - The Consolidated Summary Confirmation is the only section whose options are
 *   unlettered ("Looks correct" / "Request changes").
 * - Content inside fenced code blocks and HTML comments is never treated as a
 *   heading, option or answer tag.
 *
 * This module has no `vscode` dependency so it can be unit-tested in isolation.
 */

export type SectionKind = 'question' | 'confirmation';

export interface QuestionOption {
  /** Option letter ("A", "X"), or undefined for unlettered confirmation options. */
  letter?: string;
  /** Raw markdown text of the option, without the letter prefix. */
  text: string;
  /** True for the mandatory "Other (please specify)" option. */
  isOther: boolean;
}

export interface QuestionAnswer {
  /** Raw text after `[Answer]:`, trimmed. */
  raw: string;
  /** Letters selected, upper-cased, in file order. */
  letters: string[];
  /** Free text supplied for "Other", if any. */
  otherText: string;
  /** Free text attached after a regular letter ("B - because ..."). */
  comment?: string;
  /** For confirmation sections: the chosen label, if it matches one. */
  label?: string;
}

export interface QuestionSection {
  /** Stable key used by the UI and the writer: "Q3" or "S<line>". */
  key: string;
  kind: SectionKind;
  /** Question number for `## Qn.` headings. */
  number?: number;
  /** Trade label from `## Qn. [Trade] ...`. */
  trade?: string;
  /** Heading text without the `Qn.` / `[Trade]` prefix. */
  title: string;
  /** Markdown between the heading and the first option. */
  body: string;
  /** Markdown after the `[Answer]:` line (agent notes, follow-ups). */
  notes: string;
  options: QuestionOption[];
  multiSelect: boolean;
  answer: QuestionAnswer;
  answered: boolean;
  /** 0-based line index of the heading. */
  headingLine: number;
  /** 0-based line index of the `[Answer]:` line. */
  answerLine: number;
  /**
   * Engine-protected checkpoint (Code Generation's Plan Approval, marked by an
   * `[Approval Fingerprint]:` line). Its answer only counts when the person
   * sends the exact offered choice in the chat; writing the file is refused.
   */
  checkpoint?: 'plan-approval';
  /** Value of the checkpoint's `[Approval Fingerprint]:` line (binds the engine's receipt). */
  checkpointFingerprint?: string;
}

export interface QuestionsDocument {
  /** Markdown before the first answerable section (title, context, knowledge used). */
  preamble: string;
  sections: QuestionSection[];
  /** Markdown sections without an `[Answer]:` tag that appear after the first question. */
  interstitials: { afterKey: string; markdown: string }[];
  openCount: number;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
// "Q3." and agent follow-ups such as "Q3a." or "Q3.1." (the protocol asks for
// the next unused number, but agents do not always follow it).
const QUESTION_HEADING_RE = /^Q(\d+)((?:[a-z]|\.\d+)?)[.:)]\s*(?:\[([^\]]+)\]\s*)?(.*)$/i;
const OPTION_RE = /^\s*(?:[-*+]\s+)?([A-Z])[.)]\s+(.*)$/;
const BULLET_RE = /^\s*[-*+]\s+(.*)$/;
const ANSWER_RE = /^(\s*)\[Answer\]:[ \t]*(.*)$/;
const FENCE_RE = /^\s*(```|~~~)/;
const MULTI_RE = /select all that apply/i;
const CHECKPOINT_MARKER_RE = /^\s*\[(?:Approval Fingerprint|Planned Source)\]:/;
const OTHER_RE = /^other\b/i;

interface RawSection {
  level: number;
  headingText: string;
  headingLine: number;
  /** Line indices belonging to the section body (excluding the heading). */
  lines: number[];
}

/**
 * Marks lines that are inside fenced code blocks or HTML comments, so that the
 * parser never treats them as structure.
 */
function visibleMask(lines: string[]): boolean[] {
  const mask: boolean[] = new Array(lines.length).fill(true);
  let fence: string | null = null;
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      mask[i] = false;
      if (line.trim().startsWith(fence)) {
        fence = null;
      }
      continue;
    }
    if (inComment) {
      mask[i] = false;
      if (line.includes('-->')) {
        inComment = false;
      }
      continue;
    }
    const f = line.match(FENCE_RE);
    if (f) {
      fence = f[1];
      mask[i] = false;
      continue;
    }
    const open = line.indexOf('<!--');
    if (open !== -1 && !line.includes('-->', open)) {
      inComment = true;
      mask[i] = false;
      continue;
    }
    if (open !== -1 && line.trim().startsWith('<!--') && line.trim().endsWith('-->')) {
      mask[i] = false;
    }
  }
  return mask;
}

function splitSections(lines: string[], mask: boolean[]): RawSection[] {
  const sections: RawSection[] = [];
  let current: RawSection | null = null;
  for (let i = 0; i < lines.length; i++) {
    const h = mask[i] ? lines[i].match(HEADING_RE) : null;
    // Level-1 headings are document titles; they stay in the preamble.
    if (h && h[1].length >= 2) {
      current = { level: h[1].length, headingText: h[2].trim(), headingLine: i, lines: [] };
      sections.push(current);
      continue;
    }
    if (current) {
      current.lines.push(i);
    }
  }
  return sections;
}

/** Per-character normalization (keeps length, so indices map back to the original). */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[\u2010-\u2015]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
}

function commonPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i++;
  }
  return i;
}

function stripNormalizedPrefix(s: string, length: number): string {
  return s.slice(length);
}

export function parseAnswer(raw: string, options: QuestionOption[], kind: SectionKind): QuestionAnswer {
  const text = raw.trim();
  const result: QuestionAnswer = { raw: text, letters: [], otherText: '' };
  if (!text) {
    return result;
  }
  if (kind === 'confirmation') {
    const norm = text.replace(/^[A-Z][.)]\s*/, '').replace(/[.!]$/, '').toLowerCase();
    const match = options.find((o) => o.text.replace(/\(.*?\)/g, '').trim().toLowerCase() === norm);
    if (match) {
      result.label = match.text;
    } else {
      result.otherText = text;
    }
    return result;
  }
  const known = new Set(options.filter((o) => o.letter).map((o) => o.letter as string));
  const otherLetter = options.find((o) => o.isOther)?.letter;
  // Leading letter list: "A", "A, C", "B and D", "X: free text", "X. free text".
  const parts = text.split(/\s*(?:,|;|\band\b|\s\+\s)\s*/i);
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    const m = part.match(/^([A-Z])(?:[.):\-\s]\s*(.*))?$/);
    if (!m || !known.has(m[1])) {
      // Not a letter: everything from here on is free text.
      result.otherText = parts.slice(idx).join(', ').trim();
      if (otherLetter && !result.letters.includes(otherLetter)) {
        result.letters.push(otherLetter);
      }
      break;
    }
    const letter = m[1];
    if (!result.letters.includes(letter)) {
      result.letters.push(letter);
    }
    if (m[2]) {
      // Text after a letter runs to the end of the answer (it may contain commas):
      // "X: free text" is the Other value, "B - because ..." is a comment.
      let rest = [m[2], ...parts.slice(idx + 1)].join(', ').replace(/^[\s\-\u2013\u2014:]+/, '').trim();
      // Agents (and people) often echo the option label: "B. None after all - ...".
      // Drop the echoed label; whatever follows it is still a comment.
      const label = options.find((o) => o.letter === letter)?.text ?? '';
      const echo = commonPrefixLength(normalize(rest), normalize(label));
      // Full label echoed, or a truncated echo long enough not to be a real comment.
      const fullEcho = label.length > 0 && echo === label.length;
      const truncatedEcho = echo === rest.length && echo >= 12;
      if (letter !== otherLetter && (fullEcho || truncatedEcho)) {
        rest = stripNormalizedPrefix(rest, echo).replace(/^[\s\-–—:;,.]+/, '').trim();
      }
      if (letter === otherLetter) {
        result.otherText = rest;
      } else if (rest) {
        result.comment = rest;
      }
      break;
    }
  }
  return result;
}

function joinLines(lines: string[], idx: number[]): string {
  return idx.map((i) => lines[i]).join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
}

export function parseQuestions(content: string): QuestionsDocument {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const mask = visibleMask(lines);
  const raw = splitSections(lines, mask);

  const sections: QuestionSection[] = [];
  const interstitials: { afterKey: string; markdown: string }[] = [];
  let firstAnswerable = -1;

  raw.forEach((sec) => {
    const answerIdx = sec.lines.find((i) => mask[i] && ANSWER_RE.test(lines[i]));
    if (answerIdx === undefined) {
      const md = [lines[sec.headingLine], ...sec.lines.map((i) => lines[i])].join('\n').replace(/\s+$/, '');
      if (sections.length === 0) {
        // Still part of the preamble (e.g. "## Knowledge Used").
        return;
      }
      interstitials.push({ afterKey: sections[sections.length - 1].key, markdown: md });
      return;
    }
    if (firstAnswerable === -1) {
      firstAnswerable = sec.headingLine;
    }

    const qm = sec.headingText.match(QUESTION_HEADING_RE);
    // A section is a question when its heading says so or when it offers
    // lettered options; only unlettered sections are summary confirmations.
    const hasLettered = sec.lines.some((i) => mask[i] && i !== answerIdx && OPTION_RE.test(lines[i]));
    const kind: SectionKind = qm || hasLettered ? 'question' : 'confirmation';
    const bodyIdx: number[] = [];
    const notesIdx: number[] = [];
    const options: QuestionOption[] = [];
    let seenOption = false;
    let afterAnswer = false;

    let checkpoint: 'plan-approval' | undefined;
    let checkpointFingerprint: string | undefined;
    for (const i of sec.lines) {
      const line = lines[i];
      if (i === answerIdx) {
        afterAnswer = true;
        continue;
      }
      if (afterAnswer) {
        notesIdx.push(i);
        continue;
      }
      if (mask[i] && CHECKPOINT_MARKER_RE.test(line)) {
        // Engine binding data, not something to show the person.
        checkpoint = 'plan-approval';
        const fp = line.match(/^\s*\[Approval Fingerprint\]:\s*(\S+)/);
        if (fp) {
          checkpointFingerprint = fp[1];
        }
        continue;
      }
      if (mask[i]) {
        const om = kind === 'question' ? line.match(OPTION_RE) : null;
        if (om) {
          options.push({ letter: om[1], text: om[2].trim(), isOther: OTHER_RE.test(om[2].trim()) });
          seenOption = true;
          continue;
        }
        const bm = kind === 'confirmation' ? line.match(BULLET_RE) : null;
        if (bm) {
          options.push({ text: bm[1].trim(), isOther: false });
          seenOption = true;
          continue;
        }
        // Indented continuation of the previous option.
        if (seenOption && options.length > 0 && /^\s{2,}\S/.test(line)) {
          options[options.length - 1].text += ' ' + line.trim();
          continue;
        }
      }
      if (seenOption && line.trim() === '') {
        continue;
      }
      bodyIdx.push(i);
    }

    const answerMatch = lines[answerIdx].match(ANSWER_RE) as RegExpMatchArray;
    const title = qm ? qm[4].trim() : sec.headingText;
    const body = joinLines(lines, bodyIdx);
    const answer = parseAnswer(answerMatch[2], options, kind);
    sections.push({
      key: qm ? `Q${qm[1]}${qm[2]}` : `S${sec.headingLine}`,
      kind,
      number: qm ? Number(qm[1]) : undefined,
      trade: qm?.[3]?.trim() || undefined,
      title,
      body,
      notes: joinLines(lines, notesIdx),
      options,
      multiSelect: MULTI_RE.test(title) || MULTI_RE.test(body),
      answer,
      answered: answer.raw.length > 0,
      headingLine: sec.headingLine,
      answerLine: answerIdx,
      checkpoint,
      checkpointFingerprint,
    });
  });

  const preambleStop = firstAnswerable === -1 ? lines.length : firstAnswerable;
  const preamble = lines.slice(0, preambleStop).join('\n').replace(/\s+$/, '');

  return {
    preamble,
    sections,
    interstitials,
    openCount: sections.filter((s) => !s.answered).length,
  };
}

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();

/**
 * Builds the `[Answer]:` value for a selection made in the UI.
 * - question: "A, C", "B - comment", "A, X: free text"
 * - confirmation: "Looks correct", "Request changes - what to change"
 */
export function formatAnswer(
  section: QuestionSection,
  letters: string[],
  otherText: string,
  comment = ''
): string {
  const free = oneLine(otherText);
  const note = oneLine(comment);
  if (section.kind === 'confirmation') {
    const label = letters[0] ?? '';
    const extra = [free, note].filter(Boolean).join(' ');
    return extra ? (label ? `${label} - ${extra}` : extra) : label;
  }
  const otherLetter = section.options.find((o) => o.isOther)?.letter;
  const ordered = section.options
    .map((o) => o.letter)
    .filter((l): l is string => !!l && letters.includes(l));
  const regular = ordered.filter((l) => l !== otherLetter);
  const parts = [...regular];
  // Other goes last so its free text (which may contain commas) is unambiguous.
  if (otherLetter && ordered.includes(otherLetter)) {
    const otherValue = [free, note].filter(Boolean).join(' - ');
    parts.push(otherValue ? `${otherLetter}: ${otherValue}` : otherLetter);
    return parts.join(', ');
  }
  const value = parts.join(', ');
  return note && value ? `${value} - ${note}` : value;
}

/**
 * Returns a copy of `content` with the `[Answer]:` line of each given section
 * replaced. Every other byte of the file is preserved (line endings included).
 * Sections are matched by key against a fresh parse of `content`.
 */
export function applyAnswers(content: string, answers: Record<string, string>): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const doc = parseQuestions(content);
  for (const section of doc.sections) {
    // Protected checkpoints are answered in the chat only, never in the file.
    if (!(section.key in answers) || section.checkpoint) {
      continue;
    }
    const value = answers[section.key].replace(/\s*\n\s*/g, ' ').trim();
    const m = lines[section.answerLine].match(ANSWER_RE) as RegExpMatchArray;
    lines[section.answerLine] = `${m[1]}[Answer]:${value ? ' ' + value : ''}`;
  }
  return lines.join(eol);
}
