// What needs the user today, gathered from every store the island already
// holds — no fetch, no new database: the agents' states, the next event of the
// day, the open tasks (yours, the Notetaker's, the agents') and the unread mail
// and notices. The Today page (views/deck.ts) draws it; the tests feed it.
//
// The shape is deliberately plain so it can be built and checked without a DOM.
// Nothing here writes anything: ticking a task or opening a page is the view's
// job, through the command that owns the data.

import type { AgentTodo } from "./agent-live";
import type { NoteTodoInfo } from "./bridge";
import type { AgentTask } from "./state";
import type { ManualTask } from "./tasks";
import { nextTimedEvent, type SoonEvent } from "./soon";
import { t } from "../i18n/i18n";

/** One open to-do of the Notetaker (notes_open_todos, src-tauri/src/notes). */
export type NoteTodo = NoteTodoInfo;

/** An agent waiting on the user. */
export interface NeedYou {
  id: string;
  name: string;
  color: string;
  /** "approval" or "question": it wants an answer. "error": it stopped. */
  state: "approval" | "question" | "error";
  /** Unix ms of its last step, for "waiting 4m". */
  since: number;
}

/** One open task on the Do list, whichever list it came from. */
export interface TodayTask {
  /** Unique across the three lists: manual:<id>, note:<note>:<todo>, agent:<agent>:<text>. */
  key: string;
  kind: "manual" | "note" | "agent";
  /** The manual task's id, or the Notetaker to-do's id. */
  id: string | number;
  text: string;
  /** "YYYY-MM-DD", for a manual task's or a note to-do's own day. */
  due?: string;
  /** The agent's pill id (kind "agent"), so a click can open its page. */
  agentId?: string;
  /** The note a Notetaker to-do belongs to (kind "note"). */
  noteId?: string;
}

export interface TodayUnread {
  /** Notices that came in and were not seen yet (island/history.ts). */
  notices: number;
  /** Gmail's unread count, as the watch last reported it. */
  gmail: number;
  /** Classic Outlook's unread count, when its pill reported one. */
  outlook: number;
}

export interface TodayModel {
  needsYou: NeedYou[];
  next: SoonEvent | null;
  tasks: TodayTask[];
  unread: TodayUnread;
}

export interface TodayInput {
  now?: Date;
  /** The island's tasks (State.tasks); integrations are skipped. */
  tasks: readonly Pick<AgentTask, "id" | "name" | "color" | "state" | "isIntegration" | "waitingSince">[];
  /** When each agent last did something (agentLive(id).history.at(-1)). */
  lastStepAt?: (id: string) => number | undefined;
  manual: readonly ManualTask[];
  noteTodos: readonly NoteTodo[];
  /** Each agent's own task list (agentLive(id).todos), read-only here. */
  agentTodos?: (id: string) => readonly AgentTodo[];
  noticesUnread?: number;
  gmailUnread?: number;
  outlookUnread?: number;
}

/** The states that need the user: a question, a permission, or a stop. */
const NEEDS: readonly NeedYou["state"][] = ["approval", "question", "error"];

/** "  Deploy the site " → "deploy the site", for deduping the three lists. */
function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The Today model. A task written twice — yours and a note's, or a note's and
 * an agent's — is shown once, in the list that can act on it: yours first,
 * then the Notetaker's (it can be ticked through its command), then the
 * agent's (read-only). An agent's to-do that is already done is not an open
 * task.
 */
export function todayModel(input: TodayInput): TodayModel {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();

  const needsYou = input.tasks
    .filter((t) => !t.isIntegration && (NEEDS as readonly string[]).includes(t.state))
    .map((t) => ({
      id: t.id,
      name: t.name,
      color: t.color,
      state: t.state as NeedYou["state"],
      // The wait starts when the state does (State.updateTask), so a question
      // raised without a tool step still has a real age. A card on screen is
      // the newest thing that agent did; an agent with neither still waits now.
      since: t.waitingSince ?? input.lastStepAt?.(t.id) ?? nowMs,
    }))
    // The one that has waited longest comes first (the card on screen is the
    // oldest request: the queue shows it first, island/hooks.ts).
    .sort((a, b) => a.since - b.since || a.name.localeCompare(b.name));

  const tasks: TodayTask[] = [];
  const seen = new Set<string>();
  const push = (task: TodayTask) => {
    const key = normalize(task.text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    tasks.push(task);
  };

  for (const task of input.manual) {
    if (task.done) continue;
    push({ key: `manual:${task.id}`, kind: "manual", id: task.id, text: task.title, due: task.due });
  }
  for (const todo of input.noteTodos) {
    push({
      key: `note:${todo.noteId}:${todo.id}`,
      kind: "note",
      id: todo.id,
      text: todo.text,
      due: todo.due ?? undefined,
      noteId: todo.noteId,
    });
  }
  for (const agent of input.tasks) {
    if (agent.isIntegration || !input.agentTodos) continue;
    for (const todo of input.agentTodos(agent.id)) {
      if (todo.status === "completed") continue;
      push({
        key: `agent:${agent.id}:${normalize(todo.content)}`,
        kind: "agent",
        id: normalize(todo.content),
        text: todo.content,
        agentId: agent.id,
      });
    }
  }

  return {
    needsYou,
    next: nextTimedEvent(now),
    tasks,
    unread: {
      notices: Math.max(0, input.noticesUnread ?? 0),
      gmail: Math.max(0, input.gmailUnread ?? 0),
      outlook: Math.max(0, input.outlookUnread ?? 0),
    },
  };
}

/**
 * The short word a waiting agent wears when it has no last tool step to show
 * (a question, a Notification, a StopFailure): the state itself, not a blank.
 */
export function needStateLabel(state: NeedYou["state"]): string {
  switch (state) {
    case "approval": return t("Waiting for approval");
    case "question": return t("Waiting for an answer");
    case "error": return t("Stopped with an error");
  }
}

/** Whether there is anything at all to draw on the page (the empty state). */
export function nothingNeedsYou(m: TodayModel): boolean {
  return m.needsYou.length === 0 && !m.next && m.tasks.length === 0 &&
    m.unread.notices + m.unread.gmail + m.unread.outlook === 0;
}
