import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import * as spareHelpers from '../app/spare-change.ts';
globalThis.__ledgerSpare = spareHelpers;
import { reportingClass, isLedgerType } from '../app/transaction-classification.ts';
import { accountFlow } from '../app/investment-valuations.ts';
import * as defaultNames from '../app/default-names.ts';
import * as statistics from '../app/statistics.ts';
globalThis.__ledgerStatistics = statistics;

// Every account balance must equal the sum of its posted entries once opening balances exist.
function ledgerTotal(db, accountId) {
  return db.prepare("SELECT * FROM transactions WHERE status = 'posted' AND (account_id = ? OR destination_account_id = ?)").all(accountId, accountId)
    .reduce((sum, t) => sum + accountFlow(t, accountId), 0);
}
const balance = (db, id) => db.prepare('SELECT balance_cents FROM accounts WHERE id = ?').get(id).balance_cents;

function seedHistory(db) {
  const account = db.prepare('INSERT INTO accounts(id,user_id,name,type,balance_cents,created_at) VALUES(?,?,?,?,?,?)');
  account.run('bank', 'u', 'Bank', 'bank', 100000, '2026-08-20 09:00:00');
  account.run('card', 'u', 'Card', 'credit', -30000, '2026-08-20 09:00:00');
  account.run('fund', 'u', 'Fund', 'investment', 25000, '2026-08-20 09:00:00');
  account.run('empty', 'u', 'Empty', 'cash', 5000, '2026-08-20 09:00:00');
  const tx = db.prepare('INSERT INTO transactions(id,user_id,type,description,amount_cents,date,account_id,destination_account_id,status) VALUES(?,?,?,?,?,?,?,?,?)');
  tx.run('salary', 'u', 'income', 'Salary', 5000, '2026-08-25', 'bank', null, 'posted');
  tx.run('food', 'u', 'expense', 'Food', 20000, '2026-08-10', 'bank', null, 'posted');
  tx.run('old', 'u', 'expense', 'Wrong amount', 99999, '2026-08-01', 'bank', null, 'corrected');
  tx.run('shoes', 'u', 'expense', 'Shoes', 10000, '2026-08-22', 'card', null, 'posted');
  tx.run('invest', 'u', 'investment', 'Monthly', 5000, '2026-08-28', 'bank', 'fund', 'posted');
  tx.run('cash', 'u', 'transfer', 'ATM', 5000, '2026-08-21', 'bank', 'empty', 'posted');
}

for (const [directory, before] of [['drizzle', '0025'], ['cloudflare/migrations', '0008']]) {
  test(`${directory}: existing accounts receive opening balances without changing balances`, () => {
    const db = new DatabaseSync(':memory:');
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
    for (const name of files.filter(name => name < before)) db.exec(fs.readFileSync(path.join(directory, name), 'utf8'));
    seedHistory(db);
    for (const name of files.filter(name => name >= before)) db.exec(fs.readFileSync(path.join(directory, name), 'utf8'));
    const opening = id => db.prepare("SELECT * FROM transactions WHERE id = ?").get(`opening:${id}`);
    // Bank: 1000 = opening + 50 - 200 - 50 - 50, dated at its earliest posted entry.
    assert.deepEqual({ ...opening('bank') }, { ...opening('bank'), type: 'opening_balance', amount_cents: 125000, account_id: null, destination_account_id: 'bank', date: '2026-08-10', counts_monthly: 0 });
    // A card that started in debt records money out of the account.
    assert.equal(opening('card').account_id, 'card');
    assert.equal(opening('card').destination_account_id, null);
    assert.equal(opening('card').amount_cents, 20000);
    assert.equal(opening('fund').amount_cents, 20000);
    assert.equal(opening('empty'), undefined);
    for (const id of ['bank', 'card', 'fund', 'empty']) assert.equal(ledgerTotal(db, id), balance(db, id), id);
    assert.deepEqual([balance(db, 'bank'), balance(db, 'card'), balance(db, 'fund'), balance(db, 'empty')], [100000, -30000, 25000, 5000]);
  });
}

test('Opening balances and adjustments are never income, spending, contributions or budget activity', async () => {
  for (const type of ['opening_balance', 'balance_adjustment']) {
    assert.equal(isLedgerType(type), true);
    assert.equal(reportingClass(type), 'excluded');
  }
  const scratch = path.resolve('work/ledger-tests');
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, 'dates.mjs'), ts.transpileModule(fs.readFileSync('app/finance-dates.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  fs.writeFileSync(path.join(scratch, 'engine.mjs'), ts.transpileModule(fs.readFileSync('app/v3-engine.ts', 'utf8').replace("'./finance-dates'", "'./dates.mjs'"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const { consumesBudget } = await import(pathToFileURL(path.join(scratch, 'engine.mjs')));
  assert.equal(consumesBudget({ type: 'opening_balance', counts_monthly: 0, status: 'posted' }), false);
  assert.equal(consumesBudget({ type: 'balance_adjustment', counts_monthly: 1, status: 'posted' }), false);
});

// Route harness: the real POST handler with local auth, clock and database.
const sqlite = new DatabaseSync(':memory:');
for (const file of fs.readdirSync('drizzle').filter(name => name.endsWith('.sql')).sort()) sqlite.exec(fs.readFileSync(path.join('drizzle', file), 'utf8'));
class Statement {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...args) { return new Statement(this.sql, args); }
  async first() { return sqlite.prepare(this.sql).get(...this.args) || null; }
  async all() { return { results: sqlite.prepare(this.sql).all(...this.args) }; }
  async run() { return { meta: sqlite.prepare(this.sql).run(...this.args) }; }
}
globalThis.__ledgerNames = defaultNames;
globalThis.__ledgerTestEnv = { DB: {
  prepare: sql => new Statement(sql),
  batch: async statements => {
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(/^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(statement.sql) ? await statement.all() : await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  },
} };
const routeScratch = path.resolve('work/ledger-tests');
fs.mkdirSync(routeScratch, { recursive: true });
fs.writeFileSync(path.join(routeScratch, 'route.mjs'), ts.transpileModule(`
const env = globalThis.__ledgerTestEnv;
const getUser = async () => ({ userId: 'owner', displayName: 'Test', email: 'test@example.invalid' });
const ensureFinanceSchema = async () => {};
const financialToday = () => '2026-10-08';
const reconcileV3 = async () => {};
const { spareRoundUpCents, spareTransferStatements } = globalThis.__ledgerSpare;
const v3Snapshot = async () => ({});
const isLedgerType = (type) => ['opening_balance', 'balance_adjustment'].includes(type);
const { defaultAccountName, defaultCategories, defaultPlanName, nameLanguage, otherNames } = globalThis.__ledgerNames;
class ArchiveError extends Error { status = 409; }
const { buildStatistics, comparisonRange, effectiveComparison } = globalThis.__ledgerStatistics;
${fs.readFileSync('app/api/finance/route.ts', 'utf8').replace(/^import[^\n]*\r?\n/gm, '')}`, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
const { POST, GET } = await import(pathToFileURL(path.join(routeScratch, 'route.mjs')));
const post = (action, payload = {}) => POST(new Request('https://example.invalid/api/finance', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, payload }),
}));
sqlite.prepare("INSERT INTO profiles(user_id,currency,setup_complete) VALUES('owner','EUR',1)").run();
const accountNamed = name => sqlite.prepare('SELECT * FROM accounts WHERE user_id = ? AND name = ?').get('owner', name);
const entries = (id, type) => sqlite.prepare("SELECT * FROM transactions WHERE status = 'posted' AND type = ? AND (account_id = ? OR destination_account_id = ?) ORDER BY created_at, rowid").all(type, id, id);

test('New accounts record their starting balance as an opening entry', async () => {
  assert.equal((await post('addAccount', { name: 'Main', type: 'bank', balance: '1234.56' })).status, 200);
  assert.equal((await post('addAccount', { name: 'Visa', type: 'credit', balance: '300' })).status, 200);
  assert.equal((await post('addAccount', { name: 'Jar', type: 'cash', balance: '0' })).status, 200);
  const main = accountNamed('Main'), visa = accountNamed('Visa'), jar = accountNamed('Jar');
  assert.deepEqual(entries(main.id, 'opening_balance').map(t => [t.destination_account_id, t.account_id, t.amount_cents, t.date]), [[main.id, null, 123456, '2026-10-08']]);
  assert.deepEqual(entries(visa.id, 'opening_balance').map(t => [t.destination_account_id, t.account_id, t.amount_cents]), [[null, visa.id, 30000]]);
  assert.equal(entries(jar.id, 'opening_balance').length, 0);
  for (const account of [main, visa, jar]) assert.equal(ledgerTotal(sqlite, account.id), account.balance_cents, account.name);
});

test('Update balance records the difference once and refuses investments, no-ops and future dates', async () => {
  const main = accountNamed('Main'), visa = accountNamed('Visa');
  assert.equal((await post('adjustBalance', { accountId: main.id, balance: '1238.00', date: '2026-10-07' })).status, 200);
  assert.equal(balance(sqlite, main.id), 123800);
  assert.deepEqual(entries(main.id, 'balance_adjustment').map(t => [t.destination_account_id, t.amount_cents, t.date, t.counts_monthly]), [[main.id, 344, '2026-10-07', 0]]);
  assert.equal((await post('adjustBalance', { accountId: visa.id, balance: '250' })).status, 200);
  assert.equal(balance(sqlite, visa.id), -25000);
  assert.deepEqual(entries(visa.id, 'balance_adjustment').map(t => [t.destination_account_id, t.amount_cents]), [[visa.id, 5000]]);
  assert.equal((await post('adjustBalance', { accountId: main.id, balance: '1238.00' })).status, 400);
  assert.equal((await post('adjustBalance', { accountId: main.id, balance: '10', date: '2026-10-09' })).status, 400);
  sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('fund','owner','Fund','investment',1000)").run();
  assert.equal((await post('adjustBalance', { accountId: 'fund', balance: '20' })).status, 409);
  assert.equal(balance(sqlite, 'fund'), 1000);
  for (const account of [main, visa]) assert.equal(ledgerTotal(sqlite, account.id), balance(sqlite, account.id), account.name);
});

test('Opening balances and adjustments cannot be rewritten through transaction corrections', async () => {
  const main = accountNamed('Main');
  const [opening] = entries(main.id, 'opening_balance');
  const response = await post('correctTransaction', { transactionId: opening.id, type: 'income', amount: '1', date: '2026-10-08', accountId: main.id, description: 'x' });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Update balance/);
  assert.equal(sqlite.prepare('SELECT status FROM transactions WHERE id = ?').get(opening.id).status, 'posted');
  assert.equal(ledgerTotal(sqlite, main.id), balance(sqlite, main.id));
});

test('Overdrawn accounts and cards in credit can be added and updated with negative amounts', async () => {
  assert.equal((await post('addAccount', { name: 'Overdraft', type: 'bank', balance: '-50' })).status, 200);
  assert.equal((await post('addAccount', { name: 'Refunded card', type: 'credit', balance: '-20' })).status, 200);
  const overdraft = accountNamed('Overdraft'), refunded = accountNamed('Refunded card');
  assert.deepEqual([overdraft.balance_cents, refunded.balance_cents], [-5000, 2000]);
  assert.deepEqual(entries(overdraft.id, 'opening_balance').map(t => [t.account_id, t.destination_account_id, t.amount_cents]), [[overdraft.id, null, 5000]]);
  assert.equal((await post('adjustBalance', { accountId: overdraft.id, balance: '-12.5' })).status, 200);
  assert.equal(balance(sqlite, overdraft.id), -1250);
  assert.equal((await post('adjustBalance', { accountId: refunded.id, balance: '15' })).status, 200);
  assert.equal(balance(sqlite, refunded.id), -1500);
  for (const account of [overdraft, refunded]) assert.equal(ledgerTotal(sqlite, account.id), balance(sqlite, account.id), account.name);
});

test('Switching language renames only the defaults the user never changed', async () => {
  const category = sqlite.prepare('INSERT INTO categories(id,user_id,name,kind) VALUES(?,?,?,?)');
  category.run('c-groceries', 'owner', 'Groceries', 'expense');
  category.run('c-salary', 'owner', 'Salary', 'income');
  category.run('c-pets', 'owner', 'Pets', 'expense');
  category.run('c-health', 'owner', 'Health', 'expense');
  category.run('c-health-el', 'owner', 'Υγεία', 'expense');
  sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('a-main','owner','Main account','bank',0)").run();
  sqlite.prepare("INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES('v-main','owner','2026-10-01',?)").run(JSON.stringify({ name: 'Main plan', target: 1 }));
  sqlite.prepare("INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES('v-custom','owner','2026-10-02',?)").run(JSON.stringify({ name: 'Holiday plan', target: 1 }));
  const names = () => Object.fromEntries(sqlite.prepare("SELECT id, name FROM categories WHERE user_id='owner' AND id LIKE 'c-%'").all().map(row => [row.id, row.name]));
  const planName = id => JSON.parse(sqlite.prepare('SELECT config_json FROM v3_versions WHERE id = ?').get(id).config_json).name;
  assert.equal((await post('updateLanguage', { language: 'el' })).status, 200);
  // A Greek "Υγεία" already exists, so the English "Health" keeps its name rather than colliding.
  assert.deepEqual(names(), { 'c-groceries': 'Σούπερ μάρκετ', 'c-salary': 'Μισθός', 'c-pets': 'Pets', 'c-health': 'Health', 'c-health-el': 'Υγεία' });
  assert.equal(sqlite.prepare("SELECT name FROM accounts WHERE id='a-main'").get().name, 'Κύριος λογαριασμός');
  assert.deepEqual([planName('v-main'), planName('v-custom')], ['Κύριο πλάνο', 'Holiday plan']);
  assert.equal(sqlite.prepare("SELECT ui_language FROM profiles WHERE user_id='owner'").get().ui_language, 'el');
  assert.equal((await post('updateLanguage', { language: 'en' })).status, 200);
  assert.deepEqual(names(), { 'c-groceries': 'Groceries', 'c-salary': 'Salary', 'c-pets': 'Pets', 'c-health': 'Health', 'c-health-el': 'Υγεία' });
  assert.equal(planName('v-main'), 'Main plan');
});

for (const [directory, migration] of [['drizzle', '0030'], ['cloudflare/migrations', '0015']]) {
  test(`${directory}: in-place migration removes hidden transactions and their dependents`, () => {
    const db = new DatabaseSync(':memory:');
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
    for (const file of files.filter(name => name < migration)) db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
    for (const [id, status] of [['posted', 'posted'], ['hidden', 'corrected']]) {
      db.prepare("INSERT INTO transactions(id,user_id,type,description,amount_cents,date,status) VALUES(?,'u','expense','Test',100,'2026-09-01',?)").run(id, status);
      db.prepare("INSERT INTO v3_assignments(id,user_id,transaction_id,bucket_id,amount_cents) VALUES(?,'u',?,'bucket',100)").run(`${id}-assignment`, id);
      db.prepare("INSERT INTO v3_payment_links(transaction_id,user_id,occurrence_id) VALUES(?,'u',?)").run(id, `${id}-occurrence`);
    }
    for (const file of files.filter(name => name >= migration)) db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
    assert.deepEqual(db.prepare('SELECT id,status FROM transactions').all().map(row => ({ ...row })), [{ id: 'posted', status: 'posted' }]);
    for (const table of ['v3_assignments', 'v3_payment_links'])
      assert.deepEqual(db.prepare(`SELECT transaction_id FROM ${table}`).all().map(row => row.transaction_id), ['posted']);
    assert.equal(db.prepare('PRAGMA table_info(transactions)').all().some(column => column.name === 'replaces_transaction_id'), false);
    db.close();
  });
}

for (const [directory, migration] of [['drizzle','0030'],['cloudflare/migrations','0015']]) {
 test(`${directory}: pending spare pot is transferred once during migration`,()=>{
  const db=new DatabaseSync(':memory:'); const files=fs.readdirSync(directory).filter(name=>name.endsWith('.sql')).sort();
  for(const file of files.filter(name=>name<migration)) db.exec(fs.readFileSync(path.join(directory,file),'utf8'));
  for(const [owner,dest,status] of [['pending','pending-dest','pending'],['swept','swept-dest','swept'],['no-dest',null,'pending']]) {
   db.prepare('INSERT INTO profiles(user_id,spare_source_id,spare_destination_id) VALUES(?,?,?)').run(owner,`${owner}-source`,dest);
   for(const [id,type] of [[`${owner}-source`,'bank'],[`${owner}-dest`,'savings']]) db.prepare('INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES(?,?,?,?,0)').run(id,owner,id,type);
   db.prepare("INSERT INTO transactions(id,user_id,type,description,amount_cents,date) VALUES(?,?,'expense','Purchase',100,'2026-09-17')").run(`${owner}-tx`,owner);
   db.prepare('INSERT INTO spare_events(id,user_id,transaction_id,multiplied_cents,status) VALUES(?,?,?,?,?)').run(`${owner}-event`,owner,`${owner}-tx`,100,status);
  }
  for(const file of files.filter(name=>name>=migration)) db.exec(fs.readFileSync(path.join(directory,file),'utf8'));
  assert.deepEqual(db.prepare("SELECT user_id,type,amount_cents FROM transactions WHERE description='Spare change'").all().map(r=>({...r})),[{user_id:'pending',type:'saving',amount_cents:100}]);
  assert.deepEqual(db.prepare('SELECT id,balance_cents FROM accounts ORDER BY id').all().map(r=>r.balance_cents),[0,0,100,-100,0,0]);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='spare_events'").get(),undefined);
  for(const [table,columns] of [['profiles',['spare_auto_sweep_threshold_cents']],['transactions',['spare_change_cents','spare_excluded','replaces_transaction_id']]]) for(const column of columns) assert.ok(!db.prepare(`PRAGMA table_info(${table})`).all().some(r=>r.name===column));
  db.close();
 });
}

test('Money that belongs to another month keeps its real date for balances and counts on its own day in Insights', async () => {
  sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('counts-bank','owner','Counts bank','bank',0)").run();
  const income = (from, to) => GET(new Request(`https://example.invalid/api/finance?view=statistics&mode=income&period=custom&comparison=none&accountId=counts-bank&from=${from}&to=${to}`)).then(response => response.json()).then(body => body.summary.income);
  assert.equal((await post('addTransaction', { type: 'income', amount: '1500', description: 'November salary', date: '2026-10-08', countsOn: '2026-11-01', accountId: 'counts-bank' })).status, 200);
  const salary = sqlite.prepare("SELECT * FROM transactions WHERE account_id = 'counts-bank' AND description = 'November salary'").get();
  assert.deepEqual([salary.date, salary.counts_on], ['2026-10-08', '2026-11-01']);
  assert.equal(balance(sqlite, 'counts-bank'), 150000);
  assert.equal(await income('2026-10-01', '2026-10-31'), 0);
  assert.equal(await income('2026-11-01', '2026-11-30'), 150000);
  // The same day as the date, or a blank one, stores nothing; more than a year away is refused.
  assert.equal((await post('addTransaction', { type: 'income', amount: '10', description: 'Refund', date: '2026-10-08', countsOn: '2026-10-08', accountId: 'counts-bank' })).status, 200);
  assert.equal(sqlite.prepare("SELECT counts_on FROM transactions WHERE description = 'Refund'").get().counts_on, null);
  assert.equal((await post('addTransaction', { type: 'income', amount: '10', description: 'Far', date: '2026-10-08', countsOn: '2027-12-01', accountId: 'counts-bank' })).status, 400);
  assert.equal((await post('addTransaction', { type: 'income', amount: '10', description: 'Bad', date: '2026-10-08', countsOn: '2026-13-01', accountId: 'counts-bank' })).status, 400);
  // An edit without the field keeps it; an empty one clears it.
  const edit = extra => post('editTransaction', { transactionId: salary.id, type: 'income', amount: '1500', description: 'November salary', date: '2026-10-08', accountId: 'counts-bank', ...extra });
  assert.equal((await edit({})).status, 200);
  assert.equal(sqlite.prepare('SELECT counts_on FROM transactions WHERE id = ?').get(salary.id).counts_on, '2026-11-01');
  assert.equal((await edit({ countsOn: '' })).status, 200);
  assert.equal(sqlite.prepare('SELECT counts_on FROM transactions WHERE id = ?').get(salary.id).counts_on, null);
  assert.equal(await income('2026-10-01', '2026-10-31'), 151000);
  assert.equal(balance(sqlite, 'counts-bank'), 151000);
});
