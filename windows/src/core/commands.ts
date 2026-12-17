// Miku Command: the words the command bar (Ctrl+Alt+K) understands beyond a
// search. Everything here is pure: the bar calls parseCommandInput on every
// keystroke and draws what comes back.
//
// Two ways in:
//   "> ingat kopi tanpa gula"  — explicit command mode. The bar lists the
//                                 commands while only ">" is typed.
//   "12*7" / "https://…"       — an inline suggestion that sits above the
//                                 search results without hiding them.
// Plain text is a memory search, exactly as it always was.

import { ROUTINE_PAGES, isSafeUrl, type Routine, type RoutinePage } from "./routines";

export type CommandKind = "search" | "ask" | "remember" | "calc" | "open" | "web" | "runRoutine" | "help";

export interface CommandSpec {
  kind: Exclude<CommandKind, "help">;
  /** First word typed to invoke it (Indonesian is the primary, English the alt). */
  keyword: string;
  alt: string;
  /** Typed syntax shown in the list. Syntax, not a sentence: never translated. */
  usage: string;
}

export const COMMANDS: readonly CommandSpec[] = [
  { kind: "search", keyword: "cari", alt: "find", usage: "cari <kata>" },
  { kind: "ask", keyword: "tanya", alt: "ask", usage: "tanya <pertanyaan>" },
  { kind: "remember", keyword: "ingat", alt: "remember", usage: "ingat <fakta>" },
  { kind: "calc", keyword: "hitung", alt: "calc", usage: "hitung <ekspresi>" },
  { kind: "open", keyword: "buka", alt: "open", usage: "buka <halaman|url>" },
  { kind: "web", keyword: "web", alt: "g", usage: "web <kata>" },
  { kind: "runRoutine", keyword: "rutinitas", alt: "run", usage: "rutinitas <nama>" },
];

export interface ParsedCommand {
  kind: CommandKind;
  /** What was typed after the keyword; for "help", what to filter the list by. */
  arg: string;
  /** The user wrote the command ("(>") instead of the bar recognising an expression). */
  explicit: boolean;
  /** For "open": the hub page the argument names. */
  page?: RoutinePage;
  /** For "open": the link the argument is. */
  url?: string;
  /** For "calc": the value, when the expression is valid arithmetic. */
  value?: number;
  /** For "runRoutine": the routine the argument names. */
  routineId?: string;
}

/** Words that name a hub page in `> buka`. */
const PAGE_WORDS: Record<string, RoutinePage> = {
  home: "home",
  hari: "home",
  today: "home",
  notes: "notes",
  catatan: "notes",
  note: "notes",
  remember: "remember",
  ingat: "remember",
  memori: "remember",
  routines: "routines",
  routine: "routines",
  rutinitas: "routines",
  chat: "chat",
  tanya: "chat",
  settingsView: "settingsView",
  settingsview: "settingsView",
  settings: "settingsView",
  pengaturan: "settingsView",
  setelan: "settingsView",
};

/** Resolves what the user typed after `> buka`: a page word, a page id prefix, or nothing. */
export function resolvePage(word: string): RoutinePage | undefined {
  const key = word.trim().toLowerCase();
  if (key === "") return undefined;
  if (PAGE_WORDS[key]) return PAGE_WORDS[key];
  const matches = ROUTINE_PAGES.filter((page) => page.startsWith(key));
  return matches.length === 1 ? matches[0] : undefined;
}

/** The routines a `> rutinitas` word names: by id, then exact name, then a unique name prefix. */
export function resolveRoutine(word: string, routines: Routine[]): Routine | undefined {
  const key = word.trim().toLowerCase();
  if (key === "") return undefined;
  const byId = routines.find((r) => r.id.toLowerCase() === key);
  if (byId) return byId;
  const exact = routines.filter((r) => r.name.trim().toLowerCase() === key);
  if (exact.length === 1) return exact[0];
  const prefixed = routines.filter((r) => r.name.trim().toLowerCase().startsWith(key));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

// ── The calculator ───────────────────────────────────────────────────────────
//
// A small recursive-descent evaluator over + - * / % and parentheses. Never
// eval(): the bar takes what the user types, and a stray name must be a
// non-answer, not code run in the island.

interface EvalState {
  pos: number;
}

function skipSpaces(expr: string, state: EvalState): void {
  while (state.pos < expr.length && /\s/.test(expr[state.pos])) state.pos++;
}

function parseNumber(expr: string, state: EvalState): number | undefined {
  skipSpaces(expr, state);
  const match = /^\d+(\.\d+)?|^\.\d+/.exec(expr.slice(state.pos));
  if (!match) return undefined;
  state.pos += match[0].length;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : undefined;
}

function parseFactor(expr: string, state: EvalState): number | undefined {
  skipSpaces(expr, state);
  const char = expr[state.pos];
  if (char === "+" || char === "-") {
    state.pos++;
    const inner = parseFactor(expr, state);
    if (inner === undefined) return undefined;
    return char === "-" ? -inner : inner;
  }
  if (char === "(") {
    state.pos++;
    const inner = parseExpression(expr, state);
    if (inner === undefined) return undefined;
    skipSpaces(expr, state);
    if (expr[state.pos] !== ")") return undefined;
    state.pos++;
    return inner;
  }
  return parseNumber(expr, state);
}

function parseTerm(expr: string, state: EvalState): number | undefined {
  let value = parseFactor(expr, state);
  if (value === undefined) return undefined;
  for (;;) {
    skipSpaces(expr, state);
    const op = expr[state.pos];
    if (op !== "*" && op !== "/" && op !== "%" && op !== "×" && op !== "÷") break;
    state.pos++;
    const right = parseFactor(expr, state);
    if (right === undefined) return undefined;
    if (op === "*" || op === "×") value *= right;
    else if (op === "/" || op === "÷") {
      if (right === 0) return undefined;
      value /= right;
    } else {
      if (right === 0) return undefined;
      value %= right;
    }
  }
  return value;
}

function parseExpression(expr: string, state: EvalState): number | undefined {
  let value = parseTerm(expr, state);
  if (value === undefined) return undefined;
  for (;;) {
    skipSpaces(expr, state);
    const op = expr[state.pos];
    if (op !== "+" && op !== "-") break;
    state.pos++;
    const right = parseTerm(expr, state);
    if (right === undefined) return undefined;
    value = op === "+" ? value + right : value - right;
  }
  return value;
}

/**
 * The value of an arithmetic expression ("12*7+3", "(1+2)/4"), or undefined
 * when it is not one. A bare number is not an expression: searching "42"
 * should still search for 42.
 */
export function evaluateExpression(expr: string): number | undefined {
  const text = expr.trim();
  if (text === "" || text.length > 200) return undefined;
  if (!/^[\d\s.+\-*/%()×÷]+$/.test(text)) return undefined;
  if (!/[+\-*/%×÷]/.test(text)) return undefined;
  try {
    const state: EvalState = { pos: 0 };
    const value = parseExpression(text, state);
    if (value === undefined) return undefined;
    skipSpaces(text, state);
    if (state.pos !== text.length) return undefined;
    if (!Number.isFinite(value)) return undefined;
    return value;
  } catch {
    // A pathological paste ("((((…") must be a non-answer, never a crash in
    // the keystroke handler that called us.
    return undefined;
  }
}

/** A calculator result as a typable string: integers whole, decimals to 10 places. */
export function formatResult(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  // Rounding at 10 places must not turn a big finite number into "Infinity".
  const scaled = value * 1e10;
  const rounded = Number.isFinite(scaled) ? Math.round(scaled) / 1e10 : value;
  return String(rounded);
}

// ── Parsing the bar's text ───────────────────────────────────────────────────

const URL_SHAPE = /^https?:\/\/\S+$/i;

function finishOpen(arg: string, explicit: boolean): ParsedCommand {
  const trimmed = arg.trim();
  if (isSafeUrl(trimmed)) {
    return { kind: "open", arg: trimmed, explicit, url: trimmed };
  }
  const page = resolvePage(trimmed);
  return page ? { kind: "open", arg: trimmed, explicit, page } : { kind: "open", arg: trimmed, explicit };
}

/**
 * What the bar should do with its text. Null means a plain memory search.
 * In explicit mode (`>` first) an unknown word is a filtered command list
 * ("help"), never a search: nothing is remembered or run by accident.
 */
export function parseCommandInput(raw: string, routines: Routine[] = []): ParsedCommand | null {
  const input = raw.trim();
  if (input === "") return null;

  if (input.startsWith(">")) {
    const body = input.slice(1).trim();
    if (body === "") return { kind: "help", arg: "", explicit: true };
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(body);
    const word = (match?.[1] ?? "").toLowerCase();
    const rest = (match?.[2] ?? "").trim();
    const spec = COMMANDS.find((c) => c.keyword === word || c.alt === word);
    if (!spec) return { kind: "help", arg: word, explicit: true };
    switch (spec.kind) {
      case "open":
        return finishOpen(rest, true);
      case "calc":
        return { kind: "calc", arg: rest, explicit: true, value: evaluateExpression(rest) };
      case "runRoutine":
        return { kind: "runRoutine", arg: rest, explicit: true, routineId: resolveRoutine(rest, routines)?.id };
      default:
        return { kind: spec.kind, arg: rest, explicit: true };
    }
  }

  // Inline suggestions: only shapes a search could not have meant as a word.
  if (URL_SHAPE.test(input)) {
    return { kind: "open", arg: input, explicit: false, url: input };
  }
  const value = evaluateExpression(input);
  if (value !== undefined) {
    return { kind: "calc", arg: input, explicit: false, value };
  }
  return null;
}

/** The commands the "help" list shows: all, or those matching a typed word. */
export function commandSuggestions(filter: string): CommandSpec[] {
  const key = filter.trim().toLowerCase();
  if (key === "") return [...COMMANDS];
  return COMMANDS.filter(
    (c) => c.keyword.startsWith(key) || c.alt.startsWith(key) || c.usage.toLowerCase().startsWith(key),
  );
}
