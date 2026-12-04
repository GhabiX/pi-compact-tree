// Test-only vendored Sophon fixture; fixed commit 1875677fc8dd101433468b25784417b2c6d28744.
// folding.ts copied from review evidence/folding-1875677f.ts (harness/pi/folding.ts).
// Original folding.ts SHA-256: f83e7619db5fc0c9cae9f49b1eb8a7627f7c9dc8a7949952614956b70b4a025f
// Dependency harness/pi/fold.ts from the same commit is inlined below, unmodified.
// Original fold.ts SHA-256: e5c818455d3170c736e6ac2b212eb75877bca00edf46b0ad89d9dc586bb08d0d
// Only adaptation: remove folding.ts's ./fold.ts import; no external Sophon runtime dependency.

// The tail fold (harness/pi/README.md「尾部折叠」, the authority): a Pi session as a chain of entries, each with its
// number #k, its full text F and its summary S, and the fold node that takes a suffix of the chain in, shown by D6's
// paging. Pure: no Pi in it. harness/pi/folding.ts hands it the session's branch and does what it returns.
// Numbers are the order of the entries in the branch: Pi's session is append-only, so a number never changes, and a
// resumed session numbers the same. A fold node keeps what it decided (pointers, budget, levels, note) in its details
// and its text as written when it was made; nothing shows an old node again.

export interface Entry {
  type: string; id: string;
  message?: { role: string; content?: unknown; isError?: boolean; toolCallId?: string; command?: string; output?: string;
              excludeFromContext?: boolean; stopReason?: string; provider?: string; model?: string;
              usage?: { input?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number } };  // an assistant message's
  customType?: string; content?: unknown; details?: unknown; summary?: string;
  targetId?: string; replacement?: unknown;  // a context_edit's
  firstKeptEntryId?: string | null;  // a compaction's
}
type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
export type Level = "F" | "S" | "A";
/** A fold node: the entries it took in (their numbers, in chain order), its budget, each one's level. */
export interface Fold { k: number; pointers: number[]; budget: number; levels: Record<string, Level>; note?: string; before?: string }
/** words: a user message (the person's words; a runner's fixed prompt): a boundary, and always F. context: the sophon
 *  context (details.context): what a run was asked, a boundary too; paged as any message, as it comes whole again
 *  after a compaction (index.ts, entry.ts). */
export type Kind = "words" | "context" | "text" | "thinking" | "call" | "fold" | "message";
export interface Item {
  k: number; kind: Kind;
  entry: Entry; at: number;  // the Pi entry it is (a call: its assistant message) and that entry's place in the branch
  block?: number;  // its block in an assistant message
  call?: Block; result?: Entry;  // a call, and the entry of its result
  fold?: Fold;
}
/** The chain: every entry, numbered (items[k - 1] is #k), those in the requests now, in their order there, the
 *  session's characters a token, and the tokens each thinking takes in the requests (by number). */
export interface Chain { items: Item[]; live: Item[]; rate: number; thought: Map<number, number> }

export const blocks = (content: unknown): Block[] => Array.isArray(content) ? content as Block[] : [];
export const text = (content: unknown): string => typeof content === "string" ? content
  : blocks(content).map((b) => (b.type === "text" ? b.text ?? "" : "")).join("");
/** Local folds and their reminders protect the conversation's words, task context and complete replies alike. */
export const isAnswer = (e: Entry): boolean => e.message?.role === "assistant"
  && !blocks(e.message.content).some((b) => b.type === "toolCall");
export const localWork = (x: Item): boolean => x.kind !== "words" && x.kind !== "context" && !isAnswer(x.entry);
/** Tokens at rate characters a token (README「模型」): the session's, as its provider counted them; before a session
 *  has a measure, doc/model.md D6's 1.25. */
const D6 = 1.25;
const tokens = (s: string, rate: number) => Math.ceil(s.length / rate);
/** Entry x's tokens in the requests now: a thinking's, what the model reasoned (Chain.thought); the rest by their
 *  characters. */
export const cost = (c: Chain, x: Item) => empty(x) ? 0 : c.thought.has(x.k) ? Math.ceil(c.thought.get(x.k)!) : tokens(full(x), c.rate);
/** 31.2K: in tenths of a thousand, cut down (a reminder read back says no more than was there). */
const K = (n: number) => `${(Math.floor(n / 100) / 10).toFixed(1)}K`;
const role = (e: Entry) => (e.type === "message" ? e.message!.role : undefined);
/** Whether Pi lets a context_edit take entry e out (its SessionManager.appendContextEdit): the person's words, the
 *  model's replies, the calls' results and the plugins' messages; not its compaction, a /tree branch summary nor a !
 *  command the person ran (README「给 agent 的工具」). */
const editable = (e: Entry) => e.type === "custom_message" || ["user", "assistant", "toolResult"].includes(role(e) ?? "");
/** A fold node's: folding.ts writes it as a custom_message of customType fold, or a compaction (a compaction of Pi's
 *  own, before this plugin, has none). */
export const FOLD = "fold";
const foldOf = (e: Entry): Fold | undefined =>
  e.customType === FOLD || e.type === "compaction" ? (e.details as { fold?: Fold } | undefined)?.fold : undefined;

/** The block a call's result ends with (folding.ts adds it): its number, then the reminder if one was due. */
const TRAILER = /^〔#(\d+)〕/;
export const trailer = (k: number, reminder = "") => `〔#${k}〕${reminder}`;
const said = (result: Entry | undefined) => {
  const bs = blocks(result?.message?.content);
  return TRAILER.test(bs[bs.length - 1]?.text ?? "") ? bs.slice(0, -1) : bs;
};

/** Whether Pi sends entry e in the requests after it: a reply aborted or failed it leaves out whole (pi-ai
 *  transform-messages.js), with what it had streamed. */
const sent = (e: Entry) => role(e) !== "assistant" || !["aborted", "error"].includes(e.message!.stopReason ?? "");
/** Whether Pi sends a thinking block to its model (transform-messages.js): signed, redacted or with text. */
const sends = (b: Block & { redacted?: boolean; thinkingSignature?: string }) => !!(b.redacted || b.thinkingSignature || b.thinking?.trim());
const prompt = (e: Entry) => { const u = e.message!.usage; return (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0); };

/** Move nodes before their retained answer, preserving the order of nodes sharing an anchor. Missing anchors
 *  (for example after a compaction) leave the node where Pi projected it. This never changes stable numbers. */
export function orderBefore<T>(xs: T[], target: (x: T) => T | undefined): T[] {
  const ahead = new Map<T, T[]>(), moved = new Set<T>(), present = new Set(xs);
  for (const x of xs) {
    const to = target(x);
    if (to === undefined || to === x || !present.has(to)) continue;
    ahead.set(to, [...ahead.get(to) ?? [], x]);
    moved.add(x);
  }
  return xs.filter((x) => !moved.has(x)).flatMap((x) => [...ahead.get(x) ?? [], x]);
}

export function chain(branch: Entry[]): Chain {
  const items: Item[] = [];
  const answers = new Map(branch.filter((e) => role(e) === "toolResult").map((e) => [e.message!.toolCallId, e]));
  branch.forEach((e, at) => {
    const add = (kind: Kind, more: Partial<Item> = {}) => { items.push({ k: items.length + 1, kind, entry: e, at, ...more }); };
    const fold = foldOf(e);
    if (e.type === "message") {
      const r = role(e);
      if (r === "user") add("words");
      else if (r === "assistant") blocks(e.message!.content).forEach((b, block) =>
        add(b.type === "toolCall" ? "call" : b.type === "thinking" ? "thinking" : "text",
            b.type === "toolCall" ? { block, call: b, result: answers.get(b.id) } : { block }));
      // a ! command's; a !! command's goes to no request, nor the system prompt Pi keeps: no entries
      else if (r !== "toolResult" && r !== "system" && !e.message!.excludeFromContext) add("message");
    } else if (e.type === "custom_message")
      add(fold ? "fold" : e.customType === "sophon" && (e.details as { context?: unknown } | undefined)?.context === true ? "context" : "message",
          { fold });
    else if (e.type === "compaction" || e.type === "branch_summary") add(fold ? "fold" : "message", { fold });
  });
  // in the requests: Pi's latest compaction first (an older one gives nothing), then the entries from what it kept on
  // (firstKept null: none before it), less what a fold node took in and what a context_edit took out
  let c = -1;
  branch.forEach((e, i) => { if (e.type === "compaction") c = i; });
  const first = c < 0 ? 0 : branch.findIndex((e) => e.id === branch[c].firstKeptEntryId);
  const from = first < 0 ? c : first;
  const folded = new Set(items.flatMap((x) => x.fold?.pointers ?? []));
  const gone = new Set(branch.filter((e) => e.type === "context_edit" && e.replacement === null).map((e) => e.targetId));
  const head = items.filter((x) => x.at === c);
  const rest = items.filter((x) => x.at >= from && x.at !== c && x.entry.type !== "compaction");
  // a thinking takes in the requests what the model reasoned (the provider's usage.reasoning of its reply, shared by
  // the thinking blocks Pi sends of it, by their characters), not the summary, nothing or placeholder it gave back
  // (README「模型」); a reply with no reasoning reported: its thinking by its characters, as the
  // rest. A thinking Pi does not send takes none: one blank and unsigned, any in a request by another model.
  const model = (e: Entry) => `${e.message!.provider}/${e.message!.model}`;
  const latest = branch.findLast((e) => role(e) === "assistant" && sent(e) && prompt(e) > 0);
  const goes = (x: Item) => sends(blocks(x.entry.message!.content)[x.block!]);
  const reasoned = new Map<number, number>(), thought = new Map<number, number>(), thinking = new Map<number, Item[]>();
  for (const x of items) if (x.kind === "thinking") thinking.set(x.at, [...thinking.get(x.at) ?? [], x]);
  for (const [at, th] of thinking) {
    const e = branch[at], r = sent(e) ? e.message!.usage?.reasoning ?? 0 : 0, other = !!latest && model(latest) !== model(e);
    const go = th.filter(goes), len = go.reduce((n, x) => n + full(x).length, 0);
    if (r && go.length) reasoned.set(at, r);
    for (const x of th)
      if (other || !goes(x)) thought.set(x.k, 0);
      else if (reasoned.has(at)) thought.set(x.k, len ? r * full(x).length / len : r / go.length);
  }
  // the rate: over each pair of requests by the same model the later of which only adds to the earlier (nothing taken
  // out between: no fold, context_edit or compaction), the characters of the entries between as full() gives them,
  // the same characters every count here is of, against how much the prompt grew, as the provider reported (input,
  // cache read and write), less what the reply between reasoned; that reply's thinking not in the characters. So what
  // a provider counts otherwise (a result's framing, an image) is in the rate as it is in the counts. Each model its
  // own sums (another tokenizer); the rate is the latest request's model's. A reply Pi does not send is neither a
  // request nor characters.
  const size = new Map<number, number>();
  for (const x of items)
    if (sent(x.entry) && !(x.kind === "thinking" && (!goes(x) || reasoned.has(x.at)))) size.set(x.at, (size.get(x.at) ?? 0) + full(x).length);
  const sums = new Map<string, { chars: number; grown: number }>();
  let last: { n: number; chars: number; model: string; reasoned: number } | undefined;
  for (const [at, e] of branch.entries()) {
    if (e.type === "context_edit" || e.type === "compaction" || foldOf(e)) last = undefined;
    else if (role(e) === "assistant" && sent(e) && prompt(e)) {
      const n = prompt(e), m = model(e);
      if (last && last.model === m && n - last.reasoned > last.n) {
        const s = sums.get(m) ?? { chars: 0, grown: 0 };
        sums.set(m, { chars: s.chars + last.chars, grown: s.grown + n - last.n - last.reasoned });
      }
      last = { n, chars: 0, model: m, reasoned: reasoned.get(at) ?? 0 };
    }
    if (last) last.chars += size.get(at) ?? 0;
  }
  const m = latest && sums.get(model(latest));
  const live = [...head, ...rest].filter((x) => !folded.has(x.k) && !gone.has(x.entry.id) && sent(x.entry));
  const byId = new Map<string, Item>();
  for (const x of live) if (!byId.has(x.entry.id)) byId.set(x.entry.id, x);
  return { items, live: orderBefore(live, (x) => byId.get(x.fold?.before ?? "")),
           rate: m?.chars ? m.chars / m.grown : D6, thought };
}

// ---- F and S ----

/** What a kind of tool declares; everything else is the one rule. content: the arguments that are content, not intent
 *  (shown as their line count); key: paths (a listing: its first 10 paths are the key line), or none when it went well
 *  (a read's output is the file, an edit's or a write's a fixed sentence: no line of it says more than the shape). */
const KINDS: Record<string, { content?: string[]; key?: "paths" | "none" }> = {
  edit: { content: ["oldText", "newText"], key: "none" }, write: { content: ["content"], key: "none" },
  read: { key: "none" }, expand: { key: "none" },
  grep: { key: "paths" }, find: { key: "paths" }, ls: { key: "paths" },
};
const INTENT = 1000, HEAD = 700, TAIL = 200, LINE = 160, PATHS = 10, NAMES = 12, S_MAX = 1200;
const lines = (s: string) => (s ? s.replace(/\n$/, "").split("\n").length : 0);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const long = (s: string) => (s.length > INTENT ? `${s.slice(0, HEAD)}…（中间 ${s.length - HEAD - TAIL} 字）…${s.slice(-TAIL)}` : s);

/** A call as written: the tool, its first argument as it is if a string, the others key=value; short (S): long strings
 *  cut to their head and tail, content arguments their line count. */
function intent(c: Block, short: boolean): string {
  const content = KINDS[c.name ?? ""]?.content ?? [];
  const value = (key: string, v: unknown): unknown => typeof v === "string" ? (short && content.includes(key) ? `〈${lines(v)} 行〉` : short ? long(v) : v)
    : Array.isArray(v) ? v.map((x) => value(key, x))
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(k, x)])) : v;
  const args = Object.entries(c.arguments ?? {}).map(([k, v], i) => {
    const x = value(k, v);
    return i === 0 && typeof x === "string" ? x : `${k}=${typeof x === "string" ? x : JSON.stringify(x)}`;
  });
  return [c.name, ...args].join(" ");
}
const output = (x: Item) => text(said(x.result));

/** The full text of an entry: a call with its arguments and what came back; a fold node its whole text as made. */
export function full(x: Item): string {
  const e = x.entry;
  if (x.kind === "call") return `${intent(x.call!, false)}\n${output(x)}`;
  if (x.block !== undefined) { const b = blocks(e.message!.content)[x.block]; return b.thinking ?? b.text ?? ""; }
  if (e.type === "compaction" || e.type === "branch_summary") return e.summary ?? "";
  if (role(e) === "bashExecution") return `! ${e.message!.command}\n${e.message!.output}`;
  return text(e.type === "custom_message" ? e.content : e.message?.content);
}

/** Empty text keeps its stable number and pointer, but has nothing to display or count. */
export const empty = (x: Item): boolean => x.kind === "text" && !full(x).trim();

const FAILED = /^\s*(?:not ok\b|FAILED\b)|\bFAILED\b/;
const ERROR = /error|exception|traceback|fail|fatal|not found|no such|denied|cannot|invalid|undefined|panic|timed out/i;
/** The line Pi's bash ends a failed command's output with (tools/bash.js appendStatus): the shape, not a key line. */
const STATUS = /\n*Command (?:exited with code (\d+)|(timed out) after [^\n]*|aborted|terminated without an exit code)\s*$/;
/** S = intent + the result's shape + key lines + new names (README「S 的类型函数」), at most S_MAX characters. Text, words
 *  and messages: their first line; a fold node: its head line; thinking has none. */
function summary(x: Item, names: string[]): string | undefined {
  if (x.kind === "thinking") return undefined;
  if (x.kind !== "call") return clip(full(x).trim().split("\n")[0], S_MAX);
  const failed = x.result?.message!.isError === true, status = failed ? STATUS.exec(output(x)) : null;
  const out = status ? output(x).slice(0, status.index) : output(x), kind = KINDS[x.call!.name ?? ""] ?? {};
  const ls = out.split("\n").filter((l) => l.trim());
  const shape = !x.result ? "没有结果" : !failed ? "成功" : status?.[2] ? "超时" : status?.[1] ? `退出 ${status[1]}` : "出错";
  let key: string[];
  if (shape !== "成功") {
    const failed = ls.filter((l) => FAILED.test(l)).slice(0, 3), error = ls.findLast((l) => ERROR.test(l)) ?? ls[ls.length - 1];
    key = [...new Set([...failed, ...(error ? [error] : [])])];
  } else if (kind.key === "paths") {
    const ps = [...new Set(ls.map((l) => /^([^\s:]+)/.exec(l.trim())?.[1] ?? ""))].filter(Boolean);
    key = ps.length ? [`${ps.slice(0, PATHS).join(" ")}${ps.length > PATHS ? ` 另 ${ps.length - PATHS} 个` : ""}`] : [];
  } else key = kind.key === "none" ? [] : [ls.findLast((l) => /\d/.test(l))].filter((l): l is string => l !== undefined);
  // the intent takes what the rest leaves, so a long one does not cut off the key lines and the new names; the rest
  // is at most 4 key lines and 2 of names, which leaves a short intent whole
  const rest = [` → ${shape}，${lines(out)} 行`, ...key.map((l) => `\n| ${clip(l.trim(), LINE)}`),
                ...(names.length ? [`\n${clip(`新名字：${names.join(" ")}`, 2 * LINE)}`] : [])].join("");
  return `${clip(intent(x.call!, true), Math.max(0, S_MAX - rest.length))}${rest}`;
}

/** The identifiers in a text, each with its class: 0 a path, 1 a name (snake, camel, with digits or a dash), 2 a hash.
 *  Plain words and numbers are none. */
const WORD = /[A-Za-z0-9_./~-]+/g;
function identifiers(s: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of s.matchAll(WORD)) {
    const t = m[0].replace(/^[./-]+|[./-]+$/g, "");
    if (t.length < 3 || out.has(t)) continue;
    const c = t.includes("/") && t.length >= 4 || /^[A-Za-z_][\w-]*\.[A-Za-z][\w-]*$/.test(t) ? 0
      : /^[0-9a-f]{7,40}$/.test(t) && /\d/.test(t) && /[a-f]/.test(t) ? 2
      : /^[A-Za-z_][\w-]{3,}$/.test(t) && /_|[a-z][A-Z]|\d|[a-z]-[a-z]/.test(t) ? 1 : -1;
    if (c >= 0) out.set(t, c);
  }
  return out;
}
/** For each call of ks, the identifiers it first brought into the session (none of the entries before it had them),
 *  paths first, at most NAMES. */
function novel(items: Item[], ks: Set<number>): Map<number, string[]> {
  const seen = new Set<string>(), out = new Map<number, string[]>();
  const last = Math.max(...ks);
  for (const x of items.slice(0, last)) {
    const ids = identifiers(full(x));
    if (ks.has(x.k) && x.kind === "call")
      out.set(x.k, [...ids].filter(([t]) => !seen.has(t)).sort((a, b) => a[1] - b[1]).slice(0, NAMES).map(([t]) => t));
    for (const t of ids.keys()) seen.add(t);
  }
  return out;
}

// ---- paging ----

/** Where each entry was last used (README「分页」): its own number, or that of a later call that touched a path it
 *  touched or ran the same call again. A call touches its path argument, the paths in its arguments and itself. */
const strings = (v: unknown): string[] => typeof v === "string" ? [v]
  : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
function heats(items: Item[]): Map<number, number> {
  // the paths in the arguments' strings as written (not their JSON, whose \n would join a line's first path to an n)
  const touched = (x: Item) => x.call ? [`${x.call.name} ${JSON.stringify(x.call.arguments)}`,
    ...[...identifiers(strings(x.call.arguments).join("\n"))].filter(([, c]) => c === 0).map(([t]) => t),
    ...(typeof x.call.arguments?.path === "string" ? [x.call.arguments.path] : [])] : [];
  const last = new Map<string, number>();
  for (const x of items) for (const t of touched(x)) last.set(t, x.k);
  return new Map(items.map((x) => [x.k, Math.max(x.k, ...touched(x).map((t) => last.get(t)!))]));
}
interface Paged { k: number; words: boolean; F: number; S?: number; heat: number }
/** D6 with budget B (README「分页」): all F; over B, one step down each by (heat rank / tokens saved) smallest first;
 *  still over, coldest first to A. words stay F. Thinking has no S: its step down is to A, saving all of F, so a big
 *  thinking goes first. An entry whose S is half its F or more keeps F as its S: step 2 saves nothing on it and leaves
 *  it, step 3 takes it out by its heat. */
function page(xs: Paged[], B: number): Map<number, Level> {
  const level = new Map(xs.map((x) => [x.k, "F" as Level]));
  let total = xs.reduce((n, x) => n + x.F, 0);
  const cold = xs.filter((x) => !x.words).sort((a, b) => a.heat - b.heat || a.k - b.k);
  const nth = new Map(cold.map((x, i) => [x.k, i + 1]));
  const S = (x: Paged) => x.S === undefined ? 0 : x.S < x.F / 2 ? x.S : x.F;
  const down = cold.filter((x) => S(x) < x.F);
  for (const x of down.sort((a, b) => nth.get(a.k)! / (a.F - S(a)) - nth.get(b.k)! / (b.F - S(b)) || a.k - b.k)) {
    if (total <= B) break;
    total -= x.F - S(x);
    level.set(x.k, x.S === undefined ? "A" : "S");
  }
  for (const x of cold) {
    if (total <= B) break;
    if (level.get(x.k) === "A") continue;
    total -= S(x);
    level.set(x.k, "A");
  }
  return level;
}

// ---- the fold node ----

const DEFAULT = { share: 0.1, least: 1000, most: 4000 };
const indent = (s: string) => s.split("\n").map((l) => `  ${l}`).join("\n");
/** The node #k taking range in (live entries, in chain order): its levels by D6 in budget (default: a tenth of what it
 *  takes in, between 1K and 4K), and its text: the head line, each entry at its level, those not shown by number.
 *  said: the head line's 收起 #a–#b（before → after token）. */
export function node(c: Chain, range: Item[], k: number, budget?: number, note?: string): { fold: Fold; text: string; said: string } {
  const visible = range.filter((x) => !empty(x));
  const names = novel(c.items, new Set(visible.map((x) => x.k)));
  const heat = heats(c.items);
  const n = (x: Item) => (x.kind === "fold" ? "" : `#${x.k} `);  // a fold node's text begins with its number
  const F = new Map(visible.map((x) => [x.k, indent(n(x) + full(x))]));
  const S = new Map(visible.flatMap((x) => {
    const s = summary(x, names.get(x.k) ?? []);
    return s === undefined ? [] : [[x.k, indent(n(x) + s)] as const];
  }));
  const tk = (s: string) => tokens(s, c.rate);
  const sum = (xs: Item[]) => xs.reduce((n, x) => n + tk(F.get(x.k)!), 0);
  const before = range.reduce((n, x) => n + cost(c, x), 0);  // what it takes in the requests now
  const B = budget ?? Math.min(DEFAULT.most, Math.max(DEFAULT.least, Math.round(sum(visible.filter((x) => x.kind !== "thinking")) * DEFAULT.share)));
  const levels = page(visible.map((x) => ({ k: x.k, words: x.kind === "words", F: tk(F.get(x.k)!),
                                         S: S.has(x.k) ? tk(S.get(x.k)!) : undefined, heat: heat.get(x.k)! })), B);
  for (const x of range) if (empty(x)) levels.set(x.k, "F");
  const hidden = visible.filter((x) => levels.get(x.k) === "A").map((x) => `#${x.k}`);
  const body = [...visible.flatMap((x) => levels.get(x.k) === "A" ? [] : [(levels.get(x.k) === "F" ? F : S).get(x.k)!]),
                ...(hidden.length ? [`  另 ${hidden.length} 条不显示（${hidden.join(" ")}）`] : [])].join("\n");
  // the range in the order of the requests, as runs of numbers: a global fold's begins with the compaction before,
  // numbered after what that one kept
  const runs: number[][] = [];
  for (const x of range) if (runs.at(-1)?.at(-1) === x.k - 1) runs.at(-1)!.push(x.k); else runs.push([x.k]);
  const span = runs.map((r) => r.length > 1 ? `#${r[0]}–#${r.at(-1)}` : `#${r[0]}`).join("、");
  const said = (after: number) => `收起 ${span}（${K(before)} → ${K(after)} token）`;
  const head = (after: number) => `#${k} ${said(after)}；看原文：expand(#n)${note ? `；${note}` : ""}`;
  // the text's own tokens: the second guess is exact, as K's length changes only past a power of ten
  const after = tk(`${head(tk(`${head(0)}\n${body}`))}\n${body}`);
  return { fold: { k, pointers: range.map((x) => x.k), budget: B, levels: Object.fromEntries(levels), ...(note ? { note } : {}) },
           text: `${head(after)}\n${body}`, said: said(after) };
}

/** Entry #k of the chain (written #k or k), or why there is none. */
export function numbered(c: Chain, k: string): Item | string {
  const m = /^#?(\d+)$/.exec(k.trim());
  if (!m) return `编号要写成 #k，不是 ${JSON.stringify(k)}`;
  return c.items[Number(m[1]) - 1] ?? `没有 #${m[1]}：最后一个是 #${c.items.length}`;
}
/** Where a fold without from begins in c.live (README「给 agent 的工具」): after the latest fold node, the person's
 *  words, sophon context or entry Pi lets no context_edit take out. */
const start = (c: Chain) => c.live.findLastIndex((x) => x.kind === "fold" || x.kind === "words" || x.kind === "context" || !editable(x.entry)) + 1;
/** The range a fold from `from` (#k, or none: start(c)) takes in: the live entries from there to the end, a reply
 *  whole (from inside one: from its first block); or why not. */
export function range(c: Chain, from: string | undefined): Item[] | string {
  let i: number;
  if (from === undefined) i = start(c);
  else {
    const x = numbered(c, from);
    if (typeof x === "string") return x;
    i = c.live.indexOf(x);
    if (i < 0) {
      const into = c.items.findLast((y) => y.fold?.pointers.includes(x.k));
      return !into ? `#${x.k} 已经不在请求里`
        : into.entry.type === "compaction" ? `#${x.k} 已经收在 Pi 的压缩条目 #${into.k} 里，由下一次全局压缩收`
        : `#${x.k} 已经收在 #${into.k} 里：要收它就从 #${into.k} 起`;
    }
    while (i > 0 && c.live[i - 1].entry === x.entry) i--;
    const fixed = c.live.slice(i).findLast((y) => !editable(y.entry));
    if (fixed) return `#${fixed.k} 是 Pi ${fixed.entry.type === "compaction" ? "的压缩条目，由下一次全局压缩收" : "不许局部收起的条目"}：要收就从它之后起`;
  }
  const r = c.live.slice(i);
  // fold calls and the thinking of their reply alone are no range: nothing would be taken in but asking
  return r.some((x) => !empty(x) && x.kind !== "thinking" && x.call?.name !== "fold") ? r : `${from ?? "缺省的边界之后"}起没有可收的：范围是空的`;
}

/** What makes the fold: each Pi entry of the range, and each call's result with it, taken out (context_edit to null);
 *  a range has replies whole, so nothing it leaves is written again. */
export function edits(range: Item[]): { targetId: string; replacement: null }[] {
  const ids = new Set(range.flatMap((x) => [x.entry.id, ...(x.result ? [x.result.id] : [])]));
  return [...ids].map((targetId) => ({ targetId, replacement: null }));
}

const REMIND = 20000;
const REMINDED = /^〔#\d+〕.*共 ([\d.]+)K token 没收/;  // a trailer with a reminder
/** The reminder due at the result of call x, or none: what a fold without from would take in passes another REMIND
 *  tokens since the last reminder there (README「提醒」); never at a fold's own. outs: the outputs of x's reply so far,
 *  by call id (x's too), which come to the branch only at its turn's end; since: the total a reminder at one of them
 *  said. said: the line; total: what it counted. */
export function reminder(c: Chain, x: Item, outs: Map<string, string>, since = 0): { said: string; total: number } | undefined {
  if (x.call!.name === "fold") return undefined;
  const i = start(c), tail = c.live.slice(i).filter(localWork);
  const total = tail.reduce((n, y) => n + cost(c, y), 0)
    + [...outs].filter(([id]) => !c.items.some((y) => y.call?.id === id && y.result)).reduce((n, [, o]) => n + tokens(o, c.rate), 0);
  const reminded = Math.max(since, ...tail.map((y) => Number(REMINDED.exec(blocks(y.result?.message?.content).at(-1)?.text ?? "")?.[1] ?? 0) * 1000));
  if (Math.floor(total / REMIND) <= Math.floor(reminded / REMIND)) return undefined;
  // up to the last call whose output it counted: a reply's calls may end in any order
  const last = Math.max(...[...outs.keys()].map((id) => c.items.find((y) => y.call?.id === id)?.k ?? x.k));
  return { said: `${c.live[i - 1]?.kind === "fold" ? "上次收起以后 " : ""}#${tail[0].k}–#${last} 共 ${K(total)} token 没收；办完的可以 fold`, total };
}

// ---- harness/pi/folding.ts ----

// The tail fold in Pi (harness/pi/README.md「尾部折叠」): the tools fold and expand the agent calls, each call's result
// ending with its number (and the reminder when one is due), the fold made before the run settles, and Pi's compaction made
// a fold instead. What a fold is and shows is harness/pi/fold.ts; here only what Pi gives and takes. Nothing of it goes
// to the tree: the chain, the numbers and the fold nodes are the Pi session's (a fold node is its custom_message, a
// global fold its compaction, each with details.fold). A runner's session (index.ts) and the person's entry
// (entry.ts) both register it first, so its agent_before_settle entries come before theirs; test/test_pi.py loads it alone.

interface Message { role: string; customType?: string; details?: { fold?: Fold } }
interface Session { sessionManager: { getBranch(): Entry[]; getSessionId(): string;
  buildSessionProjection(): { entries: { sourceEntry: Entry; messages: Message[] }[] } } }
interface Tools {
  on(event: string, handler: (event: unknown, ctx: unknown) => unknown): void;
  registerTool(tool: {
    name: string; label: string; description: string; parameters: unknown;
    execute(id: string, params: Record<string, unknown>, signal: unknown, update: unknown, ctx: Session): Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;
  }): void;
}
interface Boundary { outcome: string; entries: { type: string }[] }
/** What a fold call asked, as Pi checked it against the tool's parameters. */
interface Asked { from?: string; budget?: number; note?: string }
interface Pending extends Asked { entryId: string; block?: number }
interface Result { toolCallId: string; content: { type: string; text?: string }[]; structuredContent?: unknown }
interface Compacting { branchEntries: Entry[]; preparation: { firstKeptEntryId: string; tokensBefore: number; settings: { reserveTokens: number } } }
interface Model { model?: { maxTokens: number } }

const FOLD_TOOL = `把从 from 起到这次回答结束的经过收成各轮的折叠节点：之后的请求里这些经过不再出现，人的话和每轮不带工具调用的答复留在节点外，按预算显示每条的全文或摘要，其余只留编号。条目编号是 #k，每个工具结果末尾的〔#k〕就是它的。
办完一件事、过程不再需要时调；还要回头看的先别收；要改一个已收起的文件，先重读它。这次回答完、轮到人之前（agent_before_settle）才收，其余步骤的调用和结果也收进去；同一次运行调多次，以最后一次校验通过的为准。
from 不写：从上一次收起、人的上一句话、sophon context 之后起（取最晚的）；落在一次回复中间时从这次回复的开头起。budget：节点的 token 预算，不写取收进部分（不算 thinking）的 10%（1K 到 4K）。note：可选的一行，放在节点头一行后面。`;
// The local fold takes work, never the question or the context that says what the work is.
const hasWork = (xs: Item[]) => xs.some((x) => !empty(x) && x.kind !== "thinking" && x.call?.name !== "fold");
const EXPAND_TOOL = "把条目 #k 的全文作为新的结果放到链尾，收在哪个节点里、第几层都可以；前面的不动。";

// drawn: whether Pi's terminal draws a fold node; the person's entry passes false, as for all it gives the model (entry.ts)
export default function folding(pi: Tools, drawn = true): void {
  const pending = new Map<string, Pending>();
  // JSONL remains append-only. Pi projects custom messages with their details before convertToLlm turns them
  // into user messages; reorder at that point. Projection provenance resolves anchors even for identical replies.
  pi.on("context", (event, ctx) => {
    const { messages } = event as { messages: Message[] };
    const origins = new Map<string, string[]>();
    for (const e of (ctx as Session).sessionManager.buildSessionProjection().entries)
      for (const m of e.messages) {
        const key = JSON.stringify(m);
        origins.set(key, [...origins.get(key) ?? [], e.sourceEntry.id]);
      }
    const byId = new Map<string, Message>();
    for (const m of messages) {
      const id = origins.get(JSON.stringify(m))?.shift();
      if (id !== undefined && !byId.has(id)) byId.set(id, m);
    }
    return { messages: orderBefore(messages, (m) => m.role === "custom" && m.customType === FOLD
      ? byId.get(m.details?.fold?.before ?? "") : undefined) };
  });
  pi.registerTool({
    name: "fold", label: "fold", description: FOLD_TOOL,
    parameters: { type: "object", properties: {
      from: { type: "string", description: "从哪个条目起收，如 #12" },
      budget: { type: "integer", minimum: 0, description: "节点的预算（token）" },
      note: { type: "string", description: "放在节点头一行后面的一行" } } },
    async execute(_id, params, _signal, _update, ctx) {
      const a = params as Asked, c = chain(ctx.sessionManager.getBranch());
      const r = range(c, a.from);
      if (typeof r === "string") throw new Error(`没收：${r}`);
      const taken = r.filter(localWork);
      if (!hasWork(taken)) throw new Error("没收：范围是空的（只有人的话、context、thinking 或 fold 调用）");
      const { said } = node(c, taken, c.items.length + 1, a.budget, a.note);
      // Pin even the implicit start: a compaction or another prompt must not silently change what was asked.
      pending.set(ctx.sessionManager.getSessionId(), { ...a, from: `#${r[0].k}`, entryId: r[0].entry.id, block: r[0].block });
      return { content: [{ type: "text", text: `这次回答完、轮到人之前才${said}：这是按现在算的，其余步骤的经过也收进去；人的话和每轮不带工具调用的答复留在节点外` }], details: a };
    },
  });
  pi.registerTool({
    name: "expand", label: "expand", description: EXPAND_TOOL,
    parameters: { type: "object", properties: { k: { type: "string", description: "条目编号，如 #13" } }, required: ["k"] },
    async execute(_id, params, _signal, _update, ctx) {
      const x = numbered(chain(ctx.sessionManager.getBranch()), String(params.k));
      if (typeof x === "string") throw new Error(x);
      return { content: [{ type: "text", text: empty(x) ? `#${x.k} 是空的文字块（只有空白或没有文字）` : full(x) }], details: {} };
    },
  });
  // each call's result: its number, and the reminder when the unfolded tail has grown another REMIND tokens. The
  // call's message is in the branch already: Pi keeps an assistant message (message_end) before it runs its calls; its
  // results come at the turn's end, so the reply's outputs so far are kept here, counted together, and a reminder at
  // one of them holds for the rest.
  let reply = { id: "", outs: new Map<string, string>(), reminded: 0 };
  pi.on("tool_result", (event, ctx) => {
    const e = event as Result;
    const c = chain((ctx as Session).sessionManager.getBranch());
    const x = c.items.find((y) => y.call?.id === e.toolCallId);
    if (!x) return undefined;  // a call another tool made (a codemode script's): no entry of the chain
    if (x.entry.id !== reply.id) reply = { id: x.entry.id, outs: new Map(), reminded: 0 };
    reply.outs.set(e.toolCallId, text(e.content));
    const r = reminder(c, x, reply.outs, reply.reminded);
    if (r) reply.reminded = r.total;
    return { content: [...e.content, { type: "text", text: trailer(x.k, r?.said) }], structuredContent: e.structuredContent };
  });
  // Fold before the run settles, not between tool steps. An interrupted run keeps its request in this session
  // until a normal boundary; no edits are made to its unfinished work. A later validated call replaces it.
  // index.ts / entry.ts run after us: their news follows the node, and if they continue the run, these drafts are
  // committed before that continuation. The request is consumed once; the answer at this boundary stays outside.
  pi.on("agent_before_settle", (event, ctx) => {
    const e = event as Boundary, session = (ctx as Session).sessionManager;
    const a = pending.get(session.getSessionId());
    if (!a || e.outcome !== "completed") return undefined;
    const c = chain(session.getBranch());
    // /tree keeps the session id but can replace its branch. Resolve the original entry, not a reused number.
    const anchor = c.items.find((x) => x.entry.id === a.entryId && x.block === a.block);
    const r = anchor ? range(c, `#${anchor.k}`) : "请求起点不在当前会话分支里";
    pending.delete(session.getSessionId());
    if (typeof r === "string") return { entries: [...e.entries,
      { type: "custom_message", customType: "fold_notice", content: `没收：${r}`, display: drawn }] };
    // Every reply without calls stays whole, including its thinking. Split the work at each retained reply so
    // folding from an earlier round cannot move that round's work past its answer or swallow the answer itself.
    const taken = r.filter(localWork);
    if (!hasWork(taken)) return undefined;
    const groups: { items: Item[]; before?: string }[] = [];
    let items: Item[] = [];
    for (const x of r) {
      if (isAnswer(x.entry)) {
        if (items.length) groups.push({ items, before: x.entry.id });
        items = [];
      } else if (localWork(x)) items.push(x);
    }
    if (items.length) groups.push({ items });
    // Numbers follow JSONL append order, including every per-round node and earlier boundary drafts.
    const first = c.items.length + e.entries.filter((d) => d.type === "custom_message" || d.type === "compaction").length + 1;
    return { entries: [...e.entries, ...groups.flatMap((g, i) => {
        const { fold, text: shown } = node(c, g.items, first + i, a.budget, a.note);
        if (g.before !== undefined) fold.before = g.before;
        // /tree selects a custom message's parent. Publish each node before its edits so every navigable prefix
        // either keeps the original work or has the node representing what those edits remove.
        return [{ type: "custom_message", customType: FOLD, content: shown, display: drawn, details: { fold } },
          ...edits(g.items).map((d) => ({ type: "context_edit", ...d }))];
      })] };
  });
  // Pi compacting: one fold from the head of the requests (the last global fold, if any) to what Pi keeps, in the
  // budget Pi gives a summary (its generateSummary's maxTokens: 0.8 of reserveTokens, at most the model's maxTokens when
  // it has one), no model asked; it is the compaction's summary. A sophon context is not taken in: index.ts and
  // entry.ts give it whole again after a compaction.
  pi.on("session_before_compact", (event, ctx) => {
    const e = event as Compacting;
    const c = chain(e.branchEntries);
    const kept = e.branchEntries.findIndex((x) => x.id === e.preparation.firstKeptEntryId);
    const r = c.live.filter((x) => (x.at < kept || x.entry.type === "compaction") && x.kind !== "context");
    // all before what Pi keeps is folded already or a sophon context: nothing to take in, and no compaction (none
    // returned would have Pi ask the model for its summary)
    if (!r.length) return { cancel: true };
    const most = (ctx as Model).model?.maxTokens ?? 0;
    const { fold, text: shown } = node(c, r, c.items.length + 1, Math.min(Math.floor(0.8 * e.preparation.settings.reserveTokens), most > 0 ? most : Infinity));
    return { compaction: { summary: shown, firstKeptEntryId: e.preparation.firstKeptEntryId, tokensBefore: e.preparation.tokensBefore,
                           details: { fold } } };
  });
}
