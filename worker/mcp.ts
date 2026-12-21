// The MCP endpoint (Streamable HTTP, stateless JSON responses) that AI
// assistants call with an OAuth access token. Every tool goes through the
// app's own /api/finance handler as the connected profile, so assistants get
// exactly the checks, balance updates and plan links the app itself applies.
// Restoring a backup and the first-run setup are not offered.

import type { Connection } from "./oauth.ts";

type CallApp = (request: Request) => Promise<Response>;
type Args = Record<string, unknown>;
type Context = { read: (view: string | null, params?: Args) => Promise<unknown>; write: (action: string, payload: Args) => Promise<string> };
type Tool = { name: string; title: string; description: string; write: boolean; destructive?: boolean; inputSchema: Record<string, unknown>; run: (args: Args, ctx: Context) => Promise<unknown> };

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER = { name: "remaivo", title: "Remaivo", version: "1.0.0" };
// get_overview's optional sections, and how far ahead its due payments reach.
const SECTIONS = ["activity", "plans", "goals", "investments", "spendingPlan"] as const;
const UPCOMING_DAYS = 14;
// suggest_details: purchases per call, past matches read per merchant, and the duplicate window.
const MAX_SUGGESTIONS = 15;
const HISTORY_YEARS = 2;
const DUPLICATE_DAYS = 3;

const INSTRUCTIONS = `Remaivo is a personal finance app: accounts, recorded activity (transactions), recurring and pay-later plans, goals, and a period spending plan with buckets.
- Call get_overview first: it holds today's date in the profile's timezone, the currency, and the IDs of accounts, categories and tags that other tools need. It is compact; ask for more with its include option, or use the filtered tools, only when the question needs it.
- Amounts you read are in cents (fields ending in _cents). Amounts you send are in currency units: 12.5 means 12.50.
- Dates are YYYY-MM-DD. Recorded activity must be dated today or earlier; future payments are plans (run_action addRecurring).
- Money that arrives or leaves early for a later month, such as next month's salary paid now, is recorded on the real day, so balances are right, and counts toward the month it belongs to in Insights and the plan. If it is a scheduled payment, record that payment with run_action v3Settle and today's date: it then counts on its due date by itself, and nothing is posted twice. Otherwise set countsOn on add_transaction.
- To record purchases from a screenshot, receipt or message, call suggest_details first: it proposes category, tags and account from past activity and flags possible duplicates. Show the proposals before recording.
- Changes are real and immediate. Confirm with the person before deleting or archiving anything, and before changes they did not clearly ask for.`;

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });
const ids = (description: string) => ({ type: "array", items: { type: "string" }, description });
const date = (description: string) => str(description, { pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const pick = (args: Args, names: string[]) => Object.fromEntries(names.filter(n => args[n] !== undefined && args[n] !== null && args[n] !== "").map(n => [n, args[n]]));

const TRANSACTION_TYPES = ["expense", "income", "transfer", "saving", "investment"];
const transactionFields = {
  type: str("expense, income, transfer (between your accounts), saving or investment (moves money into a savings or investment account).", { enum: TRANSACTION_TYPES }),
  amount: num("Positive amount in currency units, e.g. 12.5."),
  description: str("What it was, e.g. 'Groceries at Lidl'."),
  date: date("Day it happened, YYYY-MM-DD; today or earlier."),
  accountId: str("Account the money left (or, for income, arrived in)."),
  destinationAccountId: str("For transfer, saving and investment: the account the money went to."),
  categoryId: str("Expense or income category ID (a subcategory is fine)."),
  tagIds: ids("Tag IDs."),
  committed: bool("Expense only: a fixed or committed cost rather than discretionary."),
  excludeFromBudget: bool("Leave this out of the spending plan and monthly totals."),
  countsOn: date("Only when it belongs to another day than it happened, e.g. next month's salary paid early: the day it counts on in Insights, monthly totals and the plan (within a year). Leave out otherwise; on edit, leaving it out keeps it and sending the transaction's own date clears it."),
};

// The rest of the app's actions, with their payloads, for run_action.
const ACTIONS: Record<string, string> = {
  addAccount: "{name, type: bank|savings|cash|credit|investment|wallet|custom, balance (current balance; for credit, the amount owed), creditLimit?, color? (#hex), includeSpendable?}",
  updateAccount: "{accountId, name, type, creditLimit?, color?, includeSpendable} (send every field)",
  archiveAccount: "{accountId}",
  addInvestmentSnapshot: "{accountId (investment account), snapshotDate, value (market value), note?}",
  updateInvestmentSnapshot: "{snapshotId, accountId, snapshotDate, value, note?}",
  deleteInvestmentSnapshot: "{snapshotId}",
  addCategory: "{name, kind: expense|income, color?, parentId? (makes it a subcategory)}",
  updateCategory: "{categoryId, name, kind, color?, parentId?}",
  archiveCategory: "{categoryId}",
  addTag: "{name, color?}",
  updateTag: "{tagId, name, color?}",
  archiveTag: "{tagId}",
  addRecurring: "A future or repeating payment. {title, type: expense|income|saving|investment, amount, accountId, destinationAccountId? (saving/investment), categoryId (expense/income), tagIds?, frequency: once|daily|weekly|monthly|yearly, intervalCount (1 = every period), nextDate, endDate?, autoPost? (record it automatically when due), committed?, excludeFromBudget?}",
  updateRecurring: "{planId, title, amount, accountId, destinationAccountId?, categoryId, tagIds?, frequency, intervalCount, nextDate, anchorDay?, endDate?, autoPost?, committed?, excludeFromBudget?}",
  archiveRecurring: "{planId}",
  addInstallment: "A pay-later purchase. {title, provider?, total, installmentCount, firstDueDate, frequency: monthly|weekly, paymentAccountId, linkedCreditAccountId?, categoryId (expense), tagIds?, purchaseDate?, autoPost?, customAmounts? (one per installment)}",
  updateInstallmentPlan: "{planId, title, provider?, total, remainingCount, nextDueDate, frequency, paymentAccountId, linkedCreditAccountId?, categoryId, tagIds?, autoPost?}",
  archiveInstallmentPlan: "{planId}",
  addGoal: "{name, kind: savings|investment, target?, trackingMode: total|period|new_money, accountId? (follow an account's balance; omit to track by entries), contributed? (starting amount), startDate?, endDate? (period tracking), color?}",
  updateGoal: "{goalId, and any addGoal fields to change}",
  addGoalEntry: "For goals without an account. {goalId, date, amount, kind: add|remove, note?}",
  deleteGoalEntry: "{entryId}",
  archiveGoal: "{goalId}",
  restoreArchived: "{kind: account|category|goal|recurring|installment|bucket|tag, id} (see list_archived)",
  updateDefaultExpenseAccount: "{accountId}",
  updateSpare: "Spare-change round-ups. {enabled, sourceAccountId, destinationAccountId (savings or investment), multiplier 1-20}",
  updatePlanning: "Show or hide the spending plan. {enabled}",
  updateWeekStart: "{weekStart: 0 (Sunday) to 6}",
  updateTimezone: "{timezone (IANA name, e.g. Europe/Athens)}",
  v3Configure: "Spending plan settings; fields not sent keep their value except target. {target (spending target for the period), period: monthly|weekly|fortnightly|payday|custom, allocation: adaptive|even|weighted, carry: none|positive|signed|capped, carryCap?, payday? 1-31, weekStart?, weights? (7 numbers, Sunday first), anchor?, end? (custom period dates)}",
  v3Fund: "Set how much money this period has to spend. {amount}",
  v3Bucket: "Create or update a bucket. {id? (to update), name, kind: protected|goal, target, categoryIds, tagIds?, destinationId?, rollover: none|positive|signed|capped, rolloverCap?, priority?}",
  v3Release: "Release a bucket's unused money to everyday spending. {id (bucket)}",
  v3Reopen: "{id (bucket)}",
  v3ArchiveBucket: "{id (bucket)}",
  v3Move: "Move unused money between buckets. {from (bucket id or 'everyday'), to, amount}",
  v3Settle: "Record a scheduled payment as paid, also ahead of its due date. Paid in an earlier month or plan period than its due date, it counts on its due date in Insights and the plan, while balances change on the day paid. {id (occurrence), date? (day paid, today or earlier), amount?, matchId? (link an existing transaction instead of creating one), close? (no more to pay)}",
  v3Close: "Mark a partly paid scheduled payment done. {id (occurrence)}",
  v3Skip: "Skip a scheduled payment. {id (occurrence)}",
  v3Reschedule: "{id (occurrence), date (today or later)}",
  v3Assign: "Split a spending transaction across buckets. {transactionId, splits: [{bucketId, amount}]}",
};

const TOOLS: Tool[] = [
  {
    name: "get_overview", title: "Get overview", write: false,
    description: `A compact start: settings (currency, timezone), today's date, active accounts and balances, categories, tags, this month to date against the same days last month, payments due in the next ${UPCOMING_DAYS} days, and a summary of this period's spending plan with its buckets. Call it first to learn IDs. Add include only when the question needs more: activity (this month's transactions; list_transactions filters and pages better), plans (recurring and pay-later plans and every scheduled payment), goals (goals and their entries), investments (valuation snapshots), spendingPlan (the plan in full, with how each transaction is allocated).`,
    inputSchema: object({ include: { type: "array", items: { type: "string", enum: [...SECTIONS] }, description: "Extra sections to add; leave out for the compact overview." } }),
    run: async (args, ctx) => overview(await ctx.read(null) as Snapshot, Array.isArray(args.include) ? args.include.map(String) : []),
  },
  {
    name: "list_transactions", title: "List activity", write: false,
    description: "Recorded activity, 25 per page, newest first, with totals for every match. Without from and to it covers this month to date.",
    inputSchema: object({
      from: date("First day, YYYY-MM-DD (give with to)."), to: date("Last day, YYYY-MM-DD."),
      search: str("Text in the description, category or account."),
      accountId: str("Only this account."), categoryId: str("Only this category (with its subcategories)."), tagId: str("Only this tag."),
      transactionType: str("Only this type.", { enum: [...TRANSACTION_TYPES, "installment_payment", "installment_purchase", "opening_balance", "balance_adjustment"] }),
      origin: str("recurring: only from plans; nonrecurring: only the rest.", { enum: ["recurring", "nonrecurring"] }),
      sort: str("Sort column.", { enum: ["date", "amount", "description", "account"] }), direction: str("Sort direction.", { enum: ["desc", "asc"] }),
      page: num("Page number, from 1."),
    }),
    run: (args, ctx) => ctx.read("transactions", args),
  },
  {
    name: "get_insights", title: "Get insights", write: false,
    description: "Spending or income insights for a date range: totals, comparison with an earlier period, and breakdowns by category, subcategory, tag, account and day.",
    inputSchema: object({
      from: date("First day, YYYY-MM-DD (give with to; default this month to date)."), to: date("Last day, YYYY-MM-DD."),
      period: str("What the range is, for comparisons.", { enum: ["today", "week", "month", "year", "last7", "last30", "custom"] }),
      comparison: str("Compare with.", { enum: ["previousEquivalent", "previousMonth", "previousYear", "none"] }),
      mode: str("spending or income.", { enum: ["spending", "income"] }),
      accountId: str("Only this account."), categoryId: str("Only this category."), tagId: str("Only this tag."),
      transactionType: str("Only this type."), origin: str("recurring or nonrecurring.", { enum: ["recurring", "nonrecurring"] }),
      description: str("Only activity whose description contains this."),
    }),
    run: (args, ctx) => ctx.read("statistics", args),
  },
  {
    name: "get_accounts_report", title: "Get accounts report", write: false,
    description: "Balances of every account over a month or a year, with net worth and how it changed.",
    inputSchema: object({ period: str("YYYY-MM for a month or YYYY for a year; default this month.") }),
    run: (args, ctx) => ctx.read("accountsReport", args),
  },
  {
    name: "list_archived", title: "List archived items", write: false,
    description: "Archived accounts, categories, goals, plans, buckets and tags, 25 per page. Restore one with run_action restoreArchived.",
    inputSchema: object({ kind: str("Only this kind.", { enum: ["all", "account", "category", "goal", "recurring", "installment", "bucket", "tag"] }), q: str("Search text."), page: num("Page number, from 1.") }),
    run: (args, ctx) => ctx.read("archive", args),
  },
  {
    name: "suggest_details", title: "Suggest details", write: false,
    description: "Before recording purchases from a receipt, a bank or Google Pay screenshot, or a message, send each merchant as written (with amount and date when known). For each one it finds past activity with a similar description and returns the type, category, tags and account used most often, the description used last time, and any already-recorded transaction with the same amount within 3 days (a possible duplicate). Show the person the proposals, then record them with add_transaction.",
    inputSchema: object({
      items: { type: "array", maxItems: MAX_SUGGESTIONS, description: `Up to ${MAX_SUGGESTIONS} purchases.`, items: object({ merchant: str("Merchant or description as shown, e.g. 'LIDL HELLAS ATHINA'."), amount: num("Amount in currency units, if known."), date: date("Day of the purchase, YYYY-MM-DD, if known.") }, ["merchant"]) },
    }, ["items"]),
    run: (args, ctx) => suggestDetails(args, ctx),
  },
  {
    name: "add_transaction", title: "Record activity", write: true,
    description: "Record something that already happened: a purchase, income, or a transfer between accounts. Account balances update automatically. For future or repeating payments use run_action addRecurring.",
    inputSchema: object(transactionFields, ["type", "amount", "description", "date", "accountId"]),
    run: (args, ctx) => ctx.write("addTransaction", pick(args, Object.keys(transactionFields))),
  },
  {
    name: "edit_transaction", title: "Edit activity", write: true,
    description: "Change a recorded transaction. Send the full transaction (read it first with list_transactions); tags are kept when tagIds is left out. Balances update automatically.",
    inputSchema: object({ transactionId: str("The transaction's id."), ...transactionFields }, ["transactionId", "type", "amount", "description", "date", "accountId"]),
    run: (args, ctx) => ctx.write("editTransaction", pick(args, ["transactionId", ...Object.keys(transactionFields)])),
  },
  {
    name: "delete_transaction", title: "Delete activity", write: true, destructive: true,
    description: "Delete a recorded transaction for good. Balances are restored, and a plan payment it covered becomes due again.",
    inputSchema: object({ transactionId: str("The transaction's id.") }, ["transactionId"]),
    run: (args, ctx) => ctx.write("deleteTransaction", pick(args, ["transactionId"])),
  },
  {
    name: "set_account_balance", title: "Update account balance", write: true,
    description: "Set an account's balance to what the bank shows; the difference is recorded as an adjustment. For credit accounts give the amount owed. Investment accounts use run_action addInvestmentSnapshot instead.",
    inputSchema: object({ accountId: str("The account's id."), balance: num("The real balance in currency units."), date: date("As of this day; default today."), description: str("Note; default 'Balance adjustment'.") }, ["accountId", "balance"]),
    run: (args, ctx) => ctx.write("adjustBalance", pick(args, ["accountId", "balance", "date", "description"])),
  },
  {
    name: "run_action", title: "Change other data", write: true, destructive: true,
    description: `Any other change Remaivo supports. Pick the action and send its payload (amounts in currency units, dates YYYY-MM-DD, IDs from get_overview). Actions and payloads:\n${Object.entries(ACTIONS).map(([name, payload]) => `- ${name}: ${payload}`).join("\n")}`,
    inputSchema: object({ action: str("The action.", { enum: Object.keys(ACTIONS) }), payload: { type: "object", description: "The action's fields, as listed.", additionalProperties: true } }, ["action", "payload"]),
    run: (args, ctx) => {
      const action = String(args.action);
      if (!Object.hasOwn(ACTIONS, action)) throw new ToolError(`Unknown action ${action}.`);
      const payload = args.payload && typeof args.payload === "object" && !Array.isArray(args.payload) ? args.payload as Args : {};
      return ctx.write(action, payload);
    },
  },
];

class ToolError extends Error {}

// The app's snapshot feeds the whole Overview screen and grows with history;
// an assistant reading it on every question would spend most of its context
// on it. get_overview sends the parts most questions need and the rest on request.
type Row = Record<string, unknown>;
type Snapshot = Row & { needsSetup?: boolean; today?: string; profile?: Row; v3?: { result?: Row; occurrences?: Row[]; events?: Row[] } };
const rowsOf = (value: unknown) => (Array.isArray(value) ? value : []) as Row[];
const without = (row: Row, names: string[]) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));
const lean = (rows: unknown) => rowsOf(rows).map(row => without(row, ["user_id", "created_at"]));
const active = (rows: unknown) => lean(rowsOf(rows).filter(row => !row.archived));
const only = (row: Row, names: string[]) => Object.fromEntries(names.filter(name => row[name] !== undefined).map(name => [name, row[name]]));
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

function overview(snapshot: Snapshot, include: string[]) {
  if (!snapshot || snapshot.needsSetup || !snapshot.profile) return snapshot;
  const today = String(snapshot.today);
  const horizon = addDays(today, UPCOMING_DAYS);
  const plan = snapshot.v3?.result;
  const occurrences = rowsOf(snapshot.v3?.occurrences);
  const profile = without(snapshot.profile, ["user_id", "created_at"]);
  const result: Row = {
    today,
    profile,
    accounts: active(snapshot.accounts),
    categories: active(snapshot.categories),
    tags: active(snapshot.tags),
    month: snapshot.month,
    upcomingPayments: occurrences
      .filter(o => (o.status === "upcoming" || o.status === "partial") && String(o.due_date) <= horizon)
      .map(o => only(o, ["id", "title", "type", "due_date", "amount_cents", "paid_cents", "status", "account_id", "destination_account_id", "category_id", "committed", "auto_post"])),
    spendingPlan: plan ? {
      note: "Amounts here are in cents.",
      ...only(plan, ["start", "end", "funding", "target", "unfunded", "totalSpent", "everydaySpent", "commitmentSpent", "upcoming", "protectedRemaining", "actualRemaining", "everydayAllocation", "available", "spendable", "cashShortfall", "daily", "weekly"]),
      buckets: rowsOf(plan.buckets).map(b => only(b, ["id", "name", "kind", "target_cents", "spent", "planned", "remaining", "deficit"])),
    } : null,
    notes: "Archived items are left out (list_archived). Ask again with include for activity, plans, goals, investments or spendingPlan.",
  };
  const wanted = new Set(include);
  if (wanted.has("activity")) result.activity = lean(snapshot.transactions);
  if (wanted.has("plans")) Object.assign(result, { recurring: lean(snapshot.recurring), installmentPlans: lean(snapshot.installmentPlans), installmentPayments: lean(snapshot.installmentPayments), scheduledPayments: lean(occurrences) });
  if (wanted.has("goals")) Object.assign(result, { goals: lean(snapshot.goals), goalEntries: lean(snapshot.goalEntries) });
  if (wanted.has("investments")) result.investmentSnapshots = lean(snapshot.investmentSnapshots);
  if (wanted.has("spendingPlan") && plan) {
    result.spendingPlan = { note: "Amounts here are in cents.", ...without(plan, ["slices", "dates"]), recentChanges: snapshot.v3?.events ?? [] };
  }
  return result;
}

// Words on card statements that say nothing about the merchant.
const NOISE = new Set(["the", "and", "ltd", "llc", "inc", "sa", "ike", "oe", "ee", "epe", "co", "com", "www", "gr", "eu", "eur", "hellas", "greece", "athina", "athens", "thessaloniki", "store", "stores", "shop", "market", "pos", "card", "payment", "purchase", "online", "google", "pay", "gpay", "apple", "visa", "mastercard", "debit", "contactless"]);

export function merchantWords(merchant: string) {
  const words = merchant.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const useful = words.filter(word => word && !/^\d+$/.test(word) && !NOISE.has(word));
  // Prefer real words; short names like "BP" count only when nothing longer is left.
  const long = useful.filter(word => word.length >= 3);
  return [...new Set(long.length ? long : useful.filter(word => word.length >= 2))].slice(0, 3);
}

type Tally = Map<string, { count: number; last: string }>;
function count(tally: Tally, key: unknown, day: string) {
  if (!key) return;
  const entry = tally.get(String(key)) ?? { count: 0, last: "" };
  tally.set(String(key), { count: entry.count + 1, last: day > entry.last ? day : entry.last });
}
const ranked = (tally: Tally) => [...tally.entries()].sort((a, b) => b[1].count - a[1].count || b[1].last.localeCompare(a[1].last)).map(([id, { count, last }]) => ({ id, count, lastUsed: last }));
const tagList = (value: unknown) => { try { const parsed = JSON.parse(String(value ?? "[]")); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; } };

async function suggestDetails(args: Args, ctx: Context) {
  const items = (Array.isArray(args.items) ? args.items : []).slice(0, MAX_SUGGESTIONS) as Args[];
  if (!items.length) throw new ToolError("Send at least one item with a merchant.");
  // Recorded activity is never dated after today, so a day past UTC today covers every timezone.
  const until = addDays(new Date().toISOString().slice(0, 10), 1);
  const since = addDays(until, -366 * HISTORY_YEARS);
  return Promise.all(items.map(async item => {
    const merchant = String(item.merchant ?? "").slice(0, 120);
    let matchedOn: string | null = null;
    let matches: Row[] = [];
    for (const word of merchantWords(merchant)) {
      matches = rowsOf((await ctx.read("transactions", { from: since, to: until, search: word }) as Row).items);
      if (matches.length) { matchedOn = word; break; }
    }
    const types: Tally = new Map(), categories: Tally = new Map(), tags: Tally = new Map(), accounts: Tally = new Map();
    for (const row of matches) {
      const day = String(row.date);
      count(types, row.type, day); count(categories, row.category_id, day); count(accounts, row.account_id, day);
      for (const tag of tagList(row.tag_ids)) count(tags, tag, day);
    }
    const tagRanks = ranked(tags);
    const suggestion = matches.length ? {
      type: ranked(types)[0]?.id,
      categoryId: ranked(categories)[0]?.id ?? null,
      tagIds: tagRanks.filter(tag => tag.count * 2 >= matches.length).map(tag => tag.id),
      accountId: ranked(accounts)[0]?.id ?? null,
      description: String(matches[0].description ?? ""),
    } : null;

    const amount = Math.round(Number(item.amount) * 100);
    const day = typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : null;
    let possibleDuplicates: Row[] = [];
    if (amount > 0 && day) {
      const nearby: Row[] = [];
      for (let page = 1; page <= 4; page++) {
        const result = await ctx.read("transactions", { from: addDays(day, -DUPLICATE_DAYS), to: addDays(day, DUPLICATE_DAYS), page }) as Row;
        nearby.push(...rowsOf(result.items));
        if (page >= Number(result.totalPages ?? 1)) break;
      }
      possibleDuplicates = nearby.filter(row => Number(row.amount_cents) === amount).map(row => only(row, ["id", "date", "description", "type", "amount_cents", "account_id", "category_id"]));
    }
    return {
      merchant, matchedOn, pastMatches: matches.length, suggestion,
      alternatives: matches.length ? { categories: ranked(categories).slice(0, 3), tags: tagRanks.slice(0, 5), accounts: ranked(accounts).slice(0, 3) } : undefined,
      possibleDuplicates,
      note: matches.length ? undefined : "No past activity looks like this; choose the category from get_overview or ask the person.",
    };
  }));
}

function describe(tool: Tool) {
  return {
    name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
    annotations: { title: tool.title, readOnlyHint: !tool.write, destructiveHint: !!tool.destructive, idempotentHint: !tool.write, openWorldHint: false },
  };
}

function context(request: Request, connection: Connection, callApp: CallApp): Context {
  const origin = new URL(request.url).origin;
  const headers = {
    "x-remaivo-user-id": connection.userId,
    "x-remaivo-user-email": connection.email,
    "x-remaivo-user-name": encodeURIComponent(connection.displayName),
    "x-remaivo-user-avatar": encodeURIComponent(JSON.stringify(connection.avatar)),
  };
  async function call(init: RequestInit & { search?: string }) {
    const response = await callApp(new Request(`${origin}/api/finance${init.search ?? ""}`, { method: init.method, body: init.body, headers: { ...headers, ...(init.body ? { "content-type": "application/json" } : {}) } }));
    const data = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok || !data) throw new ToolError(data?.error || `Remaivo answered ${response.status}.`);
    return data;
  }
  return {
    read: (view, params = {}) => {
      const search = new URLSearchParams(view ? { view } : {});
      for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") search.set(name, String(value));
      const query = search.toString();
      return call({ method: "GET", search: query ? `?${query}` : "" });
    },
    write: async (action, payload) => {
      await call({ method: "POST", body: JSON.stringify({ action, payload }) });
      return "Saved. Read again (get_overview or list_transactions) to see the result.";
    },
  };
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args };
const reply = (id: Message["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const failure = (id: Message["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function answer(message: Message, request: Request, connection: Connection, callApp: CallApp) {
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    const asked = String(params.protocolVersion ?? "");
    return reply(id, {
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER,
      instructions: `${INSTRUCTIONS}\nYou are connected as ${connection.displayName}${connection.canWrite ? "" : ", read only"}.`,
    });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS.filter(t => connection.canWrite || !t.write).map(describe) });
  if (method === "tools/call") {
    const tool = TOOLS.find(t => t.name === params.name);
    if (!tool) return failure(id, -32602, `Unknown tool: ${String(params.name)}`);
    const text = (value: string, isError = false) => reply(id, { content: [{ type: "text", text: value }], isError });
    if (tool.write && !connection.canWrite) return text("This connection is read only. Reconnect Remaivo and choose 'Read and make changes' to change data.", true);
    try {
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments as Args : {};
      const result = await tool.run(args, context(request, connection, callApp));
      return text(typeof result === "string" ? result : JSON.stringify(result));
    } catch (error) {
      if (error instanceof ToolError) return text(error.message, true);
      console.error(JSON.stringify({ event: "mcp_tool_failed", tool: tool.name }));
      return text("Remaivo could not complete this. Please try again.", true);
    }
  }
  if (method === "resources/list") return reply(id, { resources: [] });
  if (method === "prompts/list") return reply(id, { prompts: [] });
  return failure(id, -32601, `Method not found: ${String(method)}`);
}

const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };

export async function handleMcp(request: Request, connection: Connection, callApp: CallApp): Promise<Response> {
  // This server keeps no sessions and sends nothing unprompted, so there is no event stream to open.
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let body: unknown;
  try { body = await request.json(); } catch { return Response.json(failure(null, -32700, "Parse error"), { status: 400, headers: jsonHeaders }); }
  const messages = (Array.isArray(body) ? body : [body]) as Message[];
  if (!messages.length || messages.some(m => !m || typeof m !== "object")) return Response.json(failure(null, -32600, "Invalid request"), { status: 400, headers: jsonHeaders });
  const answers = [];
  for (const message of messages) {
    // Notifications and responses need no answer.
    if (message.id === undefined || message.id === null || !message.method) continue;
    answers.push(await answer(message, request, connection, callApp));
  }
  if (!answers.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? answers : answers[0], { headers: jsonHeaders });
}
