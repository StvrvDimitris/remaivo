import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
const scratch=path.resolve('work/v3-tests');fs.mkdirSync(scratch,{recursive:true});
for(const [src,dest] of [['app/finance-dates.ts','dates'],['app/spare-change.ts','spare-change'],['app/v3-engine.ts','engine'],['db/ensure.ts','ensure'],['db/v3.ts','server']]){
 let s=fs.readFileSync(src,'utf8').replace("import { env } from 'cloudflare:workers';",'const env=globalThis.__testEnv;').replace('import { env } from "cloudflare:workers";','const env=globalThis.__testEnv;').replaceAll("'../app/finance-dates'","'./dates.mjs'").replaceAll("'./finance-dates'","'./dates.mjs'").replaceAll("'../app/v3-engine'","'./engine.mjs'").replaceAll("'../app/spare-change'","'./spare-change.mjs'").replaceAll('"../app/spare-change"','"./spare-change.mjs"').replaceAll("'./ensure'","'./ensure.mjs'");
 s=s.replaceAll("'./spare'","'./spare.mjs'");
 fs.writeFileSync(path.join(scratch,dest+'.mjs'),ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);
}
const sqlite=new DatabaseSync(':memory:');
class Statement{constructor(sql,args=[]){this.sql=sql;this.args=args;}bind(...args){return new Statement(this.sql,args);}async all(){return {results:sqlite.prepare(this.sql).all(...this.args)};}async first(){return sqlite.prepare(this.sql).get(...this.args)||null;}async run(){return {meta:{changes:sqlite.prepare(this.sql).run(...this.args).changes}};}}
const DB={prepare:sql=>new Statement(sql),batch:async stmts=>{sqlite.exec('BEGIN');try{const result=[];for(const s of stmts)result.push(/^\s*(SELECT|WITH|PRAGMA)\b/i.test(s.sql)?await s.all():await s.run());sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
globalThis.__testEnv={DB};
const engine=await import(pathToFileURL(path.join(scratch,'engine.mjs')));
const v3=await import(pathToFileURL(path.join(scratch,'server.mjs')));
for(const name of fs.readdirSync('drizzle').filter(n=>n.endsWith('.sql')).sort())sqlite.exec(fs.readFileSync('drizzle/'+name,'utf8'));
const user='test-owner';
const config={name:'Test',target:100000,period:'monthly',anchor:'2026-09-01',end:'2026-10-01',payday:1,allocation:'adaptive',carry:'none',carryCap:0,weights:[1,1,1,1,1,1,1],weekStart:1};
const account={id:'cash',name:'Cash',type:'checking',currency:'EUR',archived:0,include_spendable:1,balance_cents:100000};
const tx=(id,amount,extra={})=>({id,date:'2026-09-17',amount_cents:amount,type:'expense',category_id:null,account_id:'cash',destination_account_id:null,counts_monthly:1,committed:0,recurring_plan_id:null,installment_plan_id:null,description:id,status:'posted',...extra});
const occurrence=(id,amount,extra={})=>({id,source_kind:'recurring',source_id:id,scheduled_date:'2026-09-20',due_date:'2026-09-20',title:id,type:'expense',amount_cents:amount,paid_cents:0,account_id:'cash',destination_account_id:null,category_id:null,committed:1,auto_post:0,status:'upcoming',transaction_id:null,...extra});
const bucket={id:'food',name:'Food',kind:'protected',category_ids:['groceries'],target_cents:20000,released:0,priority:0,rollover:'none',rollover_cap:0,destination_id:null};
const base={today:'2026-09-17',start:'2026-09-01',end:'2026-10-01',config,funding:100000,accounts:[account],transactions:[],buckets:[],occurrences:[],assignments:[]};

test('Cent allocation conserves the full amount, dates clamp at calendar boundaries',()=>{
 for(let total=0;total<10000;total+=37)assert.equal(engine.splitWeighted(total,[1,2,0.1,1.4,2.7,8,4]).reduce((s,n)=>s+n,0),total);
 assert.deepEqual(engine.periodFor({...config,period:'payday',payday:31},'2026-02-28'),{start:'2026-02-28',end:'2026-03-31'});
 assert.deepEqual(engine.periodFor({...config,period:'fortnightly',anchor:'2026-09-04'},'2026-09-17'),{start:'2026-09-04',end:'2026-09-18'});
});
test('Budget pace uses the active period, including today, across nonmonthly boundaries',()=>{
 const pace=engine.planPace({start:'2026-09-20',end:'2026-09-27',today:'2026-09-22',target:70000,spent:25000});
 assert.equal(pace.totalDays,7);
 assert.equal(pace.elapsedDays,3);
 assert.equal(pace.expectedSpent,30000);
 assert.equal(pace.paceDifference,-5000);
 assert.equal(pace.remaining,45000);
 assert.equal(pace.projected,58333);
 assert.equal(engine.planPace({start:'2026-09-20',end:'2026-09-27',today:'2026-09-19',target:70000,spent:0}).elapsedDays,0);
 assert.equal(engine.planPace({start:'2026-09-20',end:'2026-09-27',today:'2026-09-27',target:70000,spent:25000}).elapsedDays,7);
 assert.equal(engine.planPace({start:'2026-09-20',end:'2026-09-27',today:'2026-09-22',target:0,spent:25000}),null);
});
test('Plan-end trend gives recent variable spending more weight without moving the actual total',()=>{
 const common={start:'2026-09-01',end:'2026-10-01',today:'2026-09-18',target:110000,spent:25000,firstRecordedDate:'2026-08-01',occurrences:[],buckets:[]};
 const old=engine.planEndForecast({...common,transactions:[tx('old',2000,{date:'2026-08-22'})]});
 const recent=engine.planEndForecast({...common,transactions:[tx('recent',2000,{date:'2026-09-17'})]});
 const weekOld=engine.planEndForecast({...common,transactions:[tx('week-old',2000,{date:'2026-09-10'})]});
 assert.equal(old.sampleDays,28);assert.equal(recent.sampleDays,28);
 assert.equal(recent.futureDays,12);assert.ok(recent.variableDaily>old.variableDaily);
 assert.ok(Math.abs(recent.variableDaily-2*weekOld.variableDaily)<=1); // Seven days halves a day's contribution.
 assert.equal(recent.projected,common.spent+recent.variableRemaining);
 assert.equal(old.projected,common.spent+old.variableRemaining);
});
test('A one-off spike remains in actual spending but is capped in the projected daily habit',()=>{
 const gym=tx('gym',18000,{date:'2026-09-17'});
 const result=engine.planEndForecast({start:'2026-09-01',end:'2026-10-01',today:'2026-09-18',target:110000,spent:18000,firstRecordedDate:'2026-09-08',transactions:[gym],occurrences:[],buckets:[]});
 assert.equal(result.sampleDays,10);assert.equal(result.activeDays,1);assert.equal(result.spikeDays,1);
 assert.equal(result.confidence,'low');assert.ok(result.variableDaily>0);
 assert.ok(result.variableDaily<1800); // The €180 day is not projected as €18 per calendar day.
 assert.equal(result.projected,18000+result.variableRemaining);
});
test('The zero-MAD fallback preserves a recurring weekly shop while softening an isolated large day',()=>{
 const common={start:'2026-09-01',end:'2026-10-01',today:'2026-09-18',target:110000,firstRecordedDate:'2026-08-01',occurrences:[],buckets:[]};
 const shopDates=['2026-08-27','2026-09-03','2026-09-10','2026-09-17'];
 const groceries=engine.planEndForecast({...common,spent:60000,transactions:shopDates.map((date,i)=>tx(`shop-${i}`,15000,{date}))});
 assert.equal(groceries.sampleDays,28);assert.equal(groceries.activeDays,4);
 assert.equal(groceries.spikeDays,0);assert.ok(groceries.variableDaily>0);
 const mixed=engine.planEndForecast({...common,spent:26000,transactions:[...shopDates.map((date,i)=>tx(`small-${i}`,2000,{date})),tx('one-off gym',18000,{date:'2026-09-16'})]});
 assert.equal(mixed.spikeDays,1);assert.ok(mixed.variableDaily<groceries.variableDaily);
});
test('Released, active and overspent buckets add only unspent allowance while keeping every actual charge',()=>{
 const today='2026-09-18',start='2026-09-01',end='2026-10-01';
 const fuel={...bucket,id:'fuel',name:'Fuel',category_ids:['fuel'],target_cents:15800,released:1};
 const food={...bucket,id:'food',name:'Food',category_ids:['food'],target_cents:30000,released:0};
 const goal={...bucket,id:'goal',name:'Savings milestone',kind:'goal',category_ids:[],destination_id:'savings',target_cents:10000,released:0};
 const over={...bucket,id:'over',name:'Already overspent',category_ids:['other'],target_cents:10000,released:0};
 const fuelTx=tx('fuel-charge',15800,{date:'2026-09-17',category_id:'fuel'});
 const foodTx=tx('food-shop',5000,{date:'2026-09-10',category_id:'food'});
 const everydayTx=tx('coffee',1000,{date:'2026-09-15'});
 const splitTx=tx('split',10000,{date:'2026-09-16'});
 const overTx=tx('above allowance',15000,{date:'2026-09-12',category_id:'other'});
 const foodPlan=occurrence('food-plan',5000,{category_id:'food',due_date:'2026-09-25'});
 const transactions=[fuelTx,foodTx,everydayTx,splitTx,overTx];
 const result=engine.buildBudget({...base,today,start,end,config:{...config,target:110000},funding:110000,transactions,buckets:[fuel,food,goal,over],occurrences:[foodPlan],assignments:[{transaction_id:'split',bucket_id:'food',amount_cents:6000}]});
 const forecast=engine.planEndForecast({start,end,today,target:110000,spent:result.totalSpent,firstRecordedDate:'2026-08-01',transactions:[...transactions,tx('older food',2500,{date:'2026-08-28',category_id:'food'})],occurrences:[foodPlan],buckets:result.buckets,allocationByTx:result.allocationByTx});
 assert.equal(result.totalSpent,46800);assert.equal(forecast.scheduledRemaining,5000);
 assert.equal(result.buckets.find(b=>b.id==='fuel').extra,0);
 assert.equal(result.buckets.find(b=>b.id==='food').extra,14000);
 assert.equal(result.buckets.find(b=>b.id==='goal').extra,10000);
 assert.equal(result.buckets.find(b=>b.id==='over').extra,0);
 assert.equal(result.buckets.find(b=>b.id==='over').deficit,5000);
 assert.equal(forecast.bucketExtra,24000);
 assert.equal(forecast.activeDays,2); // Coffee and the everyday portion of the split only.
 assert.equal(forecast.projected,46800+5000+24000+forecast.variableRemaining);
 const flexibleOnly=engine.planEndForecast({start,end,today,target:110000,spent:46800,firstRecordedDate:'2026-08-01',transactions:[everydayTx,tx('split everyday portion',4000,{date:'2026-09-16'})],occurrences:[foodPlan],buckets:result.buckets});
 assert.equal(forecast.variableDaily,flexibleOnly.variableDaily);
});
test('Plan-end trend counts only unpaid committed schedules, and linked payments only as actuals',()=>{
 const recurring=occurrence('rent',10000,{date:'2026-09-19',due_date:'2026-09-19',paid_cents:6000,status:'partial',transaction_id:'rent-paid'});
 const overdue=occurrence('overdue',2000,{due_date:'2026-08-29'});
 const result=engine.planEndForecast({start:'2026-09-14',end:'2026-09-21',today:'2026-09-18',target:70000,spent:14000,firstRecordedDate:'2026-09-01',transactions:[
  tx('rent-paid',6000,{date:'2026-09-17',recurring_plan_id:'rent'}),
  tx('ordinary',1000,{date:'2026-09-17'}),
  tx('committed',3000,{date:'2026-09-16',committed:1}),
  tx('today',4000,{date:'2026-09-18'})
 ],occurrences:[recurring,overdue,occurrence('optional',9999,{committed:0}),occurrence('income',9999,{type:'income'}),occurrence('transfer',9999,{type:'transfer'}),occurrence('paid',9999,{status:'paid'}),occurrence('later',9999,{due_date:'2026-09-22'})],buckets:[]});
 assert.equal(result.futureDays,2);assert.equal(result.activeDays,1);
 assert.equal(result.scheduledRemaining,6000);
 assert.equal(result.projected,14000+6000+result.variableRemaining);
});
test('Short history is marked insufficient and the plan forecast ends at the custom boundary',()=>{
 const common={start:'2026-09-17',end:'2026-09-20',target:30000,spent:5000,firstRecordedDate:'2026-09-17',transactions:[tx('today',5000,{date:'2026-09-18'})],occurrences:[occurrence('bill',2000,{due_date:'2026-09-19'})],buckets:[]};
 const sparse=engine.planEndForecast({...common,today:'2026-09-18'});
 assert.equal(sparse.sampleDays,1);assert.equal(sparse.confidence,'insufficient');assert.equal(sparse.projected,null);assert.equal(sparse.scheduledRemaining,2000);assert.equal(sparse.futureDays,1);
 const finalDay=engine.planEndForecast({...common,today:'2026-09-19'});
 assert.equal(finalDay.futureDays,0);assert.equal(finalDay.projected,7000);
 const ended=engine.planEndForecast({...common,today:'2026-09-20'});
 assert.equal(ended.futureDays,0);assert.equal(ended.scheduledRemaining,0);assert.equal(ended.projected,5000);
});
test('A €1,100 plan target stays separate from €1,081 of funded cash',()=>{
 const result=engine.buildBudget({...base,config:{...config,target:110000},funding:108100});
 assert.equal(result.target,110000);
 assert.equal(result.funding,108100);
 assert.equal(result.unfunded,1900);
 const pace=engine.planPace({start:result.start,end:result.end,today:base.today,target:result.target,spent:result.totalSpent});
 assert.equal(pace.remaining,110000);
 assert.equal(pace.expectedSpent,Math.round(110000*17/30));
});
test('Protected spending and commitments overlap once; released money, splits and deficits conserve money',()=>{
 let r=engine.buildBudget({...base,buckets:[bucket],transactions:[tx('food',5000,{category_id:'groceries'}),tx('fun',3000)],occurrences:[occurrence('foodplan',7000,{category_id:'groceries'}),occurrence('bill',10000)]});
 assert.equal(r.buckets[0].extra,8000);assert.equal(r.available,67000);assert.equal(r.totalSpent+r.protectedRemaining+r.available,r.funding);
 r=engine.buildBudget({...base,buckets:[{...bucket,released:1}],transactions:[tx('food',5000,{category_id:'groceries'})],occurrences:[occurrence('foodplan',7000,{category_id:'groceries'})]});assert.equal(r.available,88000);
 r=engine.buildBudget({...base,buckets:[bucket],transactions:[tx('mixed',25000)],assignments:[{transaction_id:'mixed',bucket_id:'food',amount_cents:15000}]});assert.equal(r.everydaySpent,10000);assert.equal(r.available,70000);
 r=engine.buildBudget({...base,buckets:[bucket],transactions:[tx('food',30000,{category_id:'groceries'}),tx('old',20000,{status:'corrected'}),tx('excluded',10000,{counts_monthly:0})]});assert.equal(r.buckets[0].deficit,10000);assert.equal(r.available,70000);
});
test('A bucket with several categories covers spending and plans from each of them once',()=>{
 const multi={...bucket,category_ids:['groceries','household']};
 const r=engine.buildBudget({...base,buckets:[multi],transactions:[tx('market',4000,{category_id:'groceries'}),tx('soap',1500,{category_id:'household'}),tx('fun',3000,{category_id:'leisure'})],occurrences:[occurrence('delivery',2000,{category_id:'household'})]});
 assert.equal(r.buckets[0].spent,5500);assert.equal(r.buckets[0].planned,2000);assert.equal(r.buckets[0].extra,12500);
 assert.equal(r.everydaySpent,3000);assert.equal(r.upcoming,0);
 assert.equal(r.totalSpent+r.protectedRemaining+r.available,r.funding);
 assert.deepEqual(engine.parseCategoryIds('["a","b"]'),['a','b']);
 assert.deepEqual(engine.parseCategoryIds('not json'),[]);
 assert.deepEqual(engine.parseCategoryIds(null),[]);
});
test('Daily and weekly guidance use one pool',()=>{
 for(const mode of ['adaptive','even','weighted'])for(const carry of ['none','positive','signed','capped']){const r=engine.buildBudget({...base,config:{...config,allocation:mode,carry,carryCap:10000},transactions:[tx('food',6000)]});assert.equal(r.available,94000);assert.equal(r.daily.spent,6000);assert.equal(r.weekly.spent,6000);}
});
test('Current Plan reconciliation preserves accounts and transaction history',async()=>{
 sqlite.prepare('INSERT INTO profiles(user_id,setup_complete) VALUES(?,1)').run(user);
 sqlite.prepare('INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES(?,?,?,?,?)').run('cash',user,'Cash','cash',98000);
 sqlite.prepare('INSERT INTO transactions(id,user_id,account_id,type,description,amount_cents,date) VALUES(?,?,?,?,?,?,?)').run('posted-expense',user,'cash','expense','Recorded purchase',2000,'2026-09-17');
 sqlite.prepare('INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES(?,?,?,?)').run('initial:'+user,user,'1900-01-01',JSON.stringify(config));
 const before=JSON.stringify(sqlite.prepare('SELECT id,balance_cents FROM accounts WHERE user_id=?').all(user));
 await v3.reconcileV3(user,base.today);
 await v3.reconcileV3(user,base.today);
 assert.equal(JSON.stringify(sqlite.prepare('SELECT id,balance_cents FROM accounts WHERE user_id=?').all(user)),before);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM transactions WHERE user_id=?').get(user).n,1);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM v3_versions WHERE user_id=?').get(user).n,1);
 const snapshot=await v3.v3Snapshot(user,base.today);
 assert.equal(snapshot.result.totalSpent,2000);
 assert.equal(snapshot.result.funding,100000);
});
test('An existing period keeps its saved configuration even when newer or overlapping periods exist',async()=>{
 const owner='saved-period-owner';
 sqlite.prepare('INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES(?,?,?,?)').run('saved-version',owner,'1900-01-01',JSON.stringify(config));
 sqlite.prepare('INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES(?,?,?,?)').run('newer-version',owner,'2026-09-10',JSON.stringify({...config,target:200000}));
 sqlite.prepare('INSERT INTO v3_periods(id,user_id,start_date,end_date,version_id,funding_cents) VALUES(?,?,?,?,?,?)').run('saved-period',owner,'2026-09-01','2026-10-01','saved-version',100000);
 const original=await v3.currentPeriod(owner,'2026-09-17');
 assert.equal(original.period.id,'saved-period');
 assert.equal(original.config.target,100000);
 sqlite.prepare('INSERT INTO v3_periods(id,user_id,start_date,end_date,version_id,funding_cents) VALUES(?,?,?,?,?,?)').run('overlapping-period',owner,'2026-09-15','2026-09-30','newer-version',200000);
 const withOverlap=await v3.currentPeriod(owner,'2026-09-17');
 assert.equal(withOverlap.period.id,'saved-period');
 assert.equal(withOverlap.config.target,100000);
});
test('All preserved schedules expand and reconcile without duplicate balances or transactions',async()=>{
 await v3.reconcileV3(user,base.today);const before=JSON.stringify(sqlite.prepare('SELECT id,balance_cents FROM accounts ORDER BY id').all());const count=sqlite.prepare('SELECT COUNT(*) n FROM transactions').get().n;
 await v3.reconcileV3(user,base.today);assert.equal(JSON.stringify(sqlite.prepare('SELECT id,balance_cents FROM accounts ORDER BY id').all()),before);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM transactions').get().n,count);
 const snap=await v3.v3Snapshot(user,base.today);assert.equal(snap.result.totalSpent+snap.result.protectedRemaining+snap.result.available,snap.result.funding);assert.equal(snap.result.buckets.length,0);
});
test('Occurrence generation skips unchanged rows while preserving schedule state and applying plan edits',async()=>{
 const owner='occurrence-generator-owner';
 sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,interval_count,next_date,end_date,committed,auto_post) VALUES('generator-recurring',?,'Recurring expense','expense',10000,'cash','monthly',1,'2026-09-25','2026-09-25',1,0)").run(owner);
 sqlite.prepare("INSERT INTO installment_plans(id,user_id,title,total_cents,paid_cents,installment_count,first_due_date,payment_account_id) VALUES('generator-plan',?,'Installment expense',6000,0,1,'2026-09-25','cash')").run(owner);
 sqlite.prepare("INSERT INTO installment_payments(id,user_id,plan_id,sequence,due_date,amount_cents) VALUES('generator-payment',?,'generator-plan',1,'2026-09-25',6000)").run(owner);
 await v3.generateOccurrences(owner,base.today);
 sqlite.exec("CREATE TABLE occurrence_write_audit(id TEXT)");
 sqlite.exec("CREATE TRIGGER audit_occurrence_update AFTER UPDATE ON v3_occurrences WHEN NEW.user_id='occurrence-generator-owner' BEGIN INSERT INTO occurrence_write_audit(id) VALUES(NEW.id); END");
 const recurringId='recurring:generator-recurring:2026-09-25';const installmentId='installment:generator-payment';
 sqlite.prepare("UPDATE v3_occurrences SET due_date='2026-09-29',status='partial',paid_cents=1000 WHERE id=?").run(recurringId);
 sqlite.prepare("UPDATE v3_occurrences SET due_date='2026-09-30' WHERE id=?").run(installmentId);
 sqlite.exec('DELETE FROM occurrence_write_audit');
 await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM occurrence_write_audit').get().n,0);
 sqlite.prepare("UPDATE recurring_plans SET title='Updated recurring',amount_cents=20000,auto_post=1 WHERE id='generator-recurring'").run();
 sqlite.prepare("UPDATE installment_plans SET title='Updated installment',auto_post=1 WHERE id='generator-plan'").run();
 sqlite.prepare("UPDATE installment_payments SET amount_cents=8000 WHERE id='generator-payment'").run();
 await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM occurrence_write_audit').get().n,2);
 const recurring=sqlite.prepare('SELECT title,amount_cents,paid_cents,due_date,status,auto_post FROM v3_occurrences WHERE id=?').get(recurringId);
 assert.deepEqual({...recurring},{title:'Updated recurring',amount_cents:10000,paid_cents:1000,due_date:'2026-09-29',status:'partial',auto_post:1});
 const installment=sqlite.prepare('SELECT title,amount_cents,due_date,status,auto_post FROM v3_occurrences WHERE id=?').get(installmentId);
 assert.deepEqual({...installment},{title:'Updated installment',amount_cents:8000,due_date:'2026-09-30',status:'upcoming',auto_post:1});
 await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM occurrence_write_audit').get().n,2);
 sqlite.prepare("UPDATE recurring_plans SET active=0 WHERE id='generator-recurring'").run();
 sqlite.prepare("UPDATE installment_payments SET status='cancelled' WHERE id='generator-payment'").run();
 await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM occurrence_write_audit').get().n,4);
 assert.deepEqual(sqlite.prepare('SELECT status FROM v3_occurrences WHERE id IN (?,?) ORDER BY id').all(installmentId,recurringId).map(row=>row.status),['cancelled','cancelled']);
 await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM occurrence_write_audit').get().n,4);
});
test('Auto-posted recurring expenses transfer each round-up once',async()=>{
 const owner='recurring-spare-owner';
 sqlite.prepare('INSERT INTO profiles(user_id,spare_enabled,spare_source_id,spare_destination_id,spare_multiplier) VALUES(?,1,?,?,3)').run(owner,'recurring-source','recurring-destination');
 for(const [id,type] of [['recurring-source','bank'],['recurring-destination','savings']]) sqlite.prepare('INSERT INTO accounts(id,user_id,name,type) VALUES(?,?,?,?)').run(id,owner,id,type);
 sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,interval_count,next_date,anchor_day,end_date,auto_post) VALUES('spare-recurring',?,'Coffee plan','expense',1234,'recurring-source','monthly',1,'2026-09-17',17,'2026-10-17',1)").run(owner);
 await v3.reconcileV3(owner,'2026-09-17');
 await v3.reconcileV3(owner,'2026-09-17');
 assert.deepEqual(sqlite.prepare('SELECT type,amount_cents FROM transactions WHERE user_id=? ORDER BY type').all(owner).map(row=>({...row})),[{type:'expense',amount_cents:1234},{type:'saving',amount_cents:198}]);
 assert.deepEqual(sqlite.prepare('SELECT balance_cents FROM accounts WHERE user_id=? ORDER BY id').all(owner).map(row=>row.balance_cents),[198,-1432]);
 await v3.reconcileV3(owner,'2026-10-17');
 await v3.reconcileV3(owner,'2026-10-17');
 assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE user_id=? AND type='saving'").get(owner).n,2);
 for (const account of sqlite.prepare('SELECT id,balance_cents FROM accounts WHERE user_id=?').all(owner)) {
  const total=sqlite.prepare("SELECT * FROM transactions WHERE user_id=? AND status='posted' AND (account_id=? OR destination_account_id=?)").all(owner,account.id,account.id).reduce((sum,t)=>sum+(t.destination_account_id===account.id?t.amount_cents:0)-(t.account_id===account.id?t.amount_cents:0),0);
  assert.equal(account.balance_cents,total,account.id);
 }
});

test('Create, move, release and configure use cash limits and reject invalid dates',async()=>{
 await v3.v3Action(user,base.today,'v3Bucket',{name:'Test groceries',target:'100',kind:'protected',rollover:'positive'});
 let s=await v3.v3Snapshot(user,base.today);const b=s.result.buckets.find(b=>b.name==='Test groceries');assert.equal(b.extra,10000);
 await v3.v3Action(user,base.today,'v3Move',{from:b.id,to:'everyday',amount:'20'});s=await v3.v3Snapshot(user,base.today);assert.equal(s.result.buckets.find(x=>x.id===b.id).target_cents,8000);
 await v3.v3Action(user,base.today,'v3Release',{id:b.id});s=await v3.v3Snapshot(user,base.today);assert.equal(s.result.buckets.find(x=>x.id===b.id).extra,0);
 await assert.rejects(v3.v3Action(user,base.today,'v3Fund',{amount:'999999'}));
 await v3.v3Action(user,base.today,'v3Configure',{...config,target:'1000',carryCap:'0'});
 await assert.rejects(v3.v3Action(user,base.today,'v3Configure',{...config,target:'1000',anchor:'2026-02-30'}));
});
test('Buckets save several categories, refuse shared or inactive ones, and keep archived links already in use',async()=>{
 const owner='multi-owner';
 sqlite.prepare("INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES('multi-version',?,'2026-09-01',?)").run(owner,JSON.stringify(config));
 for(const [id,kind] of [['m-food','expense'],['m-home','expense'],['m-fuel','expense'],['m-salary','income']])sqlite.prepare("INSERT INTO categories(id,user_id,name,kind) VALUES(?,?,?,?)").run(id,owner,id.slice(2),kind);
 await v3.v3Action(owner,base.today,'v3Bucket',{id:undefined,name:'Essentials',target:'200',kind:'protected',categoryIds:['m-food','m-home','m-food']});
 const essentials=sqlite.prepare("SELECT * FROM v3_bucket_templates WHERE user_id=? AND name='Essentials'").get(owner);
 assert.deepEqual(JSON.parse(essentials.category_ids),['m-food','m-home']);
 let s=await v3.v3Snapshot(owner,base.today);assert.deepEqual(s.result.buckets[0].category_ids,['m-food','m-home']);
 await assert.rejects(v3.v3Action(owner,base.today,'v3Bucket',{name:'Groceries',target:'50',kind:'protected',categoryIds:['m-fuel','m-home']}),/home already belongs to the Essentials bucket/);
 await assert.rejects(v3.v3Action(owner,base.today,'v3Bucket',{name:'Pay',target:'50',kind:'protected',categoryIds:['m-salary']}),/active expense categories/);
 sqlite.prepare("UPDATE categories SET archived=1 WHERE id='m-home'").run();
 await v3.v3Action(owner,base.today,'v3Bucket',{id:essentials.id,name:'Essentials',target:'250',kind:'protected',categoryIds:['m-food','m-home','m-fuel']});
 s=await v3.v3Snapshot(owner,base.today);assert.deepEqual(s.result.buckets[0].category_ids,['m-food','m-home','m-fuel']);assert.equal(s.result.buckets[0].target_cents,25000);
 await assert.rejects(v3.v3Action(owner,base.today,'v3Bucket',{name:'Later',target:'10',kind:'protected',categoryIds:['m-home']}),/active expense categories/);
 await v3.v3Action(owner,base.today,'v3Bucket',{id:essentials.id,name:'Essentials',target:'250',kind:'protected',categoryIds:[]});
 assert.equal(sqlite.prepare('SELECT category_ids FROM v3_bucket_templates WHERE id=?').get(essentials.id).category_ids,'[]');
});
test('Partial installment records once, matches existing activity without moving cash twice, settles, reschedules',async()=>{
 const a=sqlite.prepare('SELECT * FROM accounts LIMIT 1').get();const pid='test-installment';
 sqlite.prepare("INSERT INTO installment_plans(id,user_id,title,total_cents,paid_cents,installment_count,frequency,first_due_date,payment_account_id) VALUES(?,?,?,10000,0,1,'monthly','2026-09-22',?)").run(pid,user,'Test purchase',a.id);
 sqlite.prepare("INSERT INTO installment_payments(id,user_id,plan_id,sequence,due_date,amount_cents) VALUES('test-payment',?,?,1,'2026-09-22',10000)").run(user,pid);
 await v3.generateOccurrences(user,base.today);
 await v3.v3Action(user,base.today,'v3Reschedule',{id:'installment:test-payment',date:'2026-09-25'});
 await v3.settleOccurrence(user,'installment:test-payment',base.today,3000);
 assert.equal(sqlite.prepare('SELECT balance_cents FROM accounts WHERE id=?').get(a.id).balance_cents,a.balance_cents-3000);assert.equal(sqlite.prepare('SELECT paid_cents FROM installment_plans WHERE id=?').get(pid).paid_cents,3000);
 sqlite.prepare("INSERT INTO transactions(id,user_id,type,description,amount_cents,date,account_id) VALUES('match-tx',?,'installment_payment','Previously entered',7000,'2026-09-17',?)").run(user,a.id);sqlite.prepare('UPDATE accounts SET balance_cents=balance_cents-7000 WHERE id=?').run(a.id);
 await v3.settleOccurrence(user,'installment:test-payment',base.today,7000,'match-tx');
 assert.equal(sqlite.prepare('SELECT balance_cents FROM accounts WHERE id=?').get(a.id).balance_cents,a.balance_cents-10000);assert.equal(sqlite.prepare('SELECT paid_cents FROM installment_plans WHERE id=?').get(pid).paid_cents,10000);
 await assert.rejects(v3.settleOccurrence(user,'installment:test-payment',base.today));
 await v3.generateOccurrences(user,base.today);assert.equal(sqlite.prepare('SELECT status FROM v3_occurrences WHERE id=?').get('installment:test-payment').status,'paid');
});


test('Excluded recurring payments do not reserve or consume budget but still post and move balances',async()=>{
 const owner='recurring-excluded-owner';
 for(const [id,type,balance] of [['recurring-excluded-main','bank',20000],['recurring-excluded-vwce','investment',0]])sqlite.prepare('INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES(?,?,?,?,?)').run(id,owner,id,type,balance);
 sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,destination_account_id,frequency,next_date,counts_monthly,auto_post) VALUES('recurring-excluded-plan',?,'Invest','investment',10000,'recurring-excluded-main','recurring-excluded-vwce','monthly','2026-09-17',0,1)").run(owner);
 await v3.generateOccurrences(owner,base.today);
 const oid='recurring:recurring-excluded-plan:2026-09-17';
 const o=sqlite.prepare('SELECT * FROM v3_occurrences WHERE id=?').get(oid);assert.equal(o.counts_monthly,0);
 assert.equal(engine.buildBudget({...base,occurrences:[o]}).protectedRemaining,0);
 assert.equal(engine.planEndForecast({start:base.start,end:base.end,today:base.today,target:100000,spent:0,transactions:[],occurrences:[o],buckets:[]}).scheduledRemaining,0);
 await v3.reconcileV3(owner,base.today);
 const txs=sqlite.prepare("SELECT * FROM transactions WHERE user_id=? AND status='posted'").all(owner);
 assert.equal(txs.length,1);assert.equal(txs[0].counts_monthly,0);assert.equal(txs[0].amount_cents,10000);
 assert.equal(engine.buildBudget({...base,transactions:txs}).totalSpent,0);
 assert.equal(sqlite.prepare("SELECT balance_cents n FROM accounts WHERE id='recurring-excluded-main'").get().n,10000);
 assert.equal(sqlite.prepare("SELECT balance_cents n FROM accounts WHERE id='recurring-excluded-vwce'").get().n,10000);
 sqlite.prepare("UPDATE recurring_plans SET counts_monthly=1 WHERE id='recurring-excluded-plan'").run();await v3.generateOccurrences(owner,base.today);
 assert.equal(sqlite.prepare('SELECT counts_monthly n FROM v3_occurrences WHERE id=?').get(oid).n,0);
 assert.equal(sqlite.prepare("SELECT counts_monthly n FROM v3_occurrences WHERE source_id='recurring-excluded-plan' AND scheduled_date>'2026-09-17' ORDER BY scheduled_date LIMIT 1").get().n,1);
});
test('A recurring payment closes with less or more than planned, and a partly paid one can be marked as done',async()=>{
 const account=sqlite.prepare("SELECT id FROM accounts WHERE user_id=? AND archived=0 AND type!='investment' ORDER BY id LIMIT 1").get(user).id;
 for(const id of ['close-less','close-more','mark-done'])sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,interval_count,next_date,committed,auto_post) VALUES(?,?,?,'expense',1200,?,'weekly',2,?,1,0)").run(id,user,id,account,base.today);
 await v3.generateOccurrences(user,base.today);
 const occurrence=id=>sqlite.prepare('SELECT status,paid_cents FROM v3_occurrences WHERE id=?').get(`recurring:${id}:${base.today}`);
 const next=id=>sqlite.prepare('SELECT next_date FROM recurring_plans WHERE id=?').get(id).next_date;
 await v3.settleOccurrence(user,`recurring:close-less:${base.today}`,base.today,1000,undefined,true);
 assert.deepEqual({...occurrence('close-less')},{status:'paid',paid_cents:1000});assert.notEqual(next('close-less'),base.today);
 await v3.settleOccurrence(user,`recurring:close-more:${base.today}`,base.today,1500);
 assert.deepEqual({...occurrence('close-more')},{status:'paid',paid_cents:1500});
 assert.equal(sqlite.prepare("SELECT amount_cents FROM transactions WHERE recurring_plan_id='close-more'").get().amount_cents,1500);
 await v3.settleOccurrence(user,`recurring:mark-done:${base.today}`,base.today,500);
 assert.deepEqual({...occurrence('mark-done')},{status:'partial',paid_cents:500});assert.equal(next('mark-done'),base.today);
 await v3.v3Action(user,base.today,'v3Close',{id:`recurring:mark-done:${base.today}`});
 assert.deepEqual({...occurrence('mark-done')},{status:'paid',paid_cents:500});assert.notEqual(next('mark-done'),base.today);
 await assert.rejects(v3.v3Action(user,base.today,'v3Close',{id:`recurring:mark-done:${base.today}`}),/not available/);
});
test('Savings and investment contributions are reported apart from other commitments without changing totals',()=>{
 const r=engine.buildBudget({...base,buckets:[],transactions:[tx('bill',4000,{committed:1}),tx('vwce',2000,{type:'investment'}),tx('pot',1000,{type:'saving'}),tx('lunch',500)],occurrences:[occurrence('rent',30000),occurrence('auto-invest',2300,{type:'investment'})]});
 assert.deepEqual([r.commitmentSpent,r.contributionSpent,r.upcoming,r.contributionUpcoming,r.totalSpent,r.totalContributed],[7000,3000,32300,2300,7500,3000]);
 assert.equal(r.totalSpent+r.protectedRemaining+r.available,r.funding);
});


test('Tag-limited buckets cover matching spending and plans and overlap only when compatible',()=>{
 const daily={...bucket,id:'daily',tag_ids:['t-daily']}, leisure={...bucket,id:'leisure',tag_ids:'["t-leisure"]'};
 const r=engine.buildBudget({...base,buckets:[daily,leisure],transactions:[tx('daily-shop',3000,{category_id:'groceries',tag_ids:'["t-daily"]'}),tx('leisure-shop',4000,{category_id:'groceries',tag_ids:['t-leisure']}),tx('untagged-shop',2000,{category_id:'groceries'})],occurrences:[occurrence('daily-plan',5000,{category_id:'groceries',tag_ids:['t-daily']})]});
 assert.equal(r.buckets.find(b=>b.id==='daily').spent,3000);assert.equal(r.buckets.find(b=>b.id==='daily').planned,5000);
 assert.equal(r.buckets.find(b=>b.id==='leisure').spent,4000);assert.equal(r.everydaySpent,2000);
 assert.equal(r.totalSpent+r.protectedRemaining+r.available,r.funding);
 const b=tags=>({category_ids:['food'],tag_ids:tags});
 assert.equal(engine.bucketsOverlap(b(['t-daily']),b(['t-leisure'])),false);
 assert.equal(engine.bucketsOverlap(b(['t-daily']),b(['t-daily'])),true);
 assert.equal(engine.bucketsOverlap(b(['t-daily']),b([])),true);
 assert.equal(engine.bucketsOverlap(b(['t-daily']),b(['t-other'])),false);
 assert.equal(engine.bucketsOverlap(b(['t-daily']),{category_ids:['other'],tag_ids:['t-daily']}),false);
 assert.equal(engine.bucketsOverlap({...b([]),covers:['food','child']},{category_ids:['child'],tag_ids:[]}),true);
 const childResult=engine.buildBudget({...base,buckets:[{...bucket,covers:['groceries','child']}],transactions:[tx('child',500,{category_id:'child'})],occurrences:[]});
 assert.equal(childResult.buckets[0].spent,500);
});

test('Bucket tag validation permits disjoint tags',async()=>{
 const owner='tag-bucket-owner';
 sqlite.prepare('INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES(?,?,?,?)').run('tag-version',owner,'1900-01-01',JSON.stringify(config));
 sqlite.prepare("INSERT INTO categories(id,user_id,name,kind) VALUES('tag-food',?,'Food','expense')").run(owner);
 const tag=sqlite.prepare('INSERT INTO tags(id,user_id,name,archived) VALUES(?,?,?,?)');tag.run('tag-daily',owner,'Daily',0);tag.run('tag-leisure',owner,'Leisure',0);tag.run('tag-person',owner,'Person',0);tag.run('tag-old',owner,'Old',1);
 const add=(name,categoryIds,tagIds)=>v3.v3Action(owner,base.today,'v3Bucket',{name,target:'100',kind:'protected',categoryIds,tagIds});
 await add('Daily',['tag-food'],['tag-daily']);await add('Leisure',['tag-food'],['tag-leisure']);
 await assert.rejects(add('All',['tag-food'],[]),/Food purchases with these tags already belong to the Daily bucket/);
 await assert.rejects(add('Mixed',['tag-food'],['tag-daily','tag-person']),/already belong/);
 await assert.rejects(add('No category',[],['tag-daily']),/Choose the categories this bucket covers before limiting it to tags/);
 await assert.rejects(add('Archived',['tag-food'],['tag-old']),/Choose active tags/);
 const snapshot=await v3.v3Snapshot(owner,base.today);
 assert.deepEqual(snapshot.result.buckets.map(b=>[b.name,b.tag_ids]).sort(),[['Daily',['tag-daily']],['Leisure',['tag-leisure']]]);
});

test('Recurring occurrence tags follow the plan and its settled transaction',async()=>{
 const owner='tag-plan-owner', oid='recurring:tag-plan:2026-09-17';
 sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('tag-cash',?,'Cash','cash',10000)").run(owner);
 sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,next_date,auto_post,tag_ids) VALUES('tag-plan',?,'Plan','expense',1000,'tag-cash','monthly','2026-09-17',0,?)").run(owner,JSON.stringify(['z','a']));
 await v3.generateOccurrences(owner,base.today);
 const tags=()=>sqlite.prepare('SELECT tag_ids FROM v3_occurrences WHERE id=?').get(oid).tag_ids;
 assert.equal(tags(),JSON.stringify(['a','z']));
 sqlite.prepare("UPDATE recurring_plans SET tag_ids=? WHERE id='tag-plan'").run(JSON.stringify(['new']));
 await v3.generateOccurrences(owner,base.today);assert.equal(tags(),JSON.stringify(['new']));
 await v3.settleOccurrence(owner,oid,base.today);
 assert.equal(sqlite.prepare("SELECT tag_ids FROM transactions WHERE user_id=? AND recurring_plan_id='tag-plan'").get(owner).tag_ids,JSON.stringify(['new']));
});

test('A parent bucket covers child spending in the database snapshot',async()=>{
 const owner='child-bucket-owner';
 sqlite.prepare('INSERT INTO v3_versions(id,user_id,effective_from,config_json) VALUES(?,?,?,?)').run('child-version',owner,'1900-01-01',JSON.stringify(config));
 sqlite.prepare("INSERT INTO categories(id,user_id,name,kind) VALUES('parent-bucket',?,'Parent','expense')").run(owner);
 sqlite.prepare("INSERT INTO categories(id,user_id,name,kind,parent_id) VALUES('child-bucket',?,'Child','expense','parent-bucket')").run(owner);
 sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('child-cash',?,'Cash','cash',100000)").run(owner);
 await v3.v3Action(owner,base.today,'v3Bucket',{name:'Parent',target:'100',kind:'protected',categoryIds:['parent-bucket'],tagIds:[]});
 sqlite.prepare("INSERT INTO transactions(id,user_id,account_id,category_id,type,description,amount_cents,date) VALUES('child-tx',?,'child-cash','child-bucket','expense','Purchase',500,?)").run(owner,base.today);
 const snapshot=await v3.v3Snapshot(owner,base.today);
 assert.equal(snapshot.result.buckets.find(b=>b.name==='Parent').spent,500);
});

test('Recorded recurring expenses round up once; matching an existing transaction does not round up again',async()=>{
 const owner='recorded-spare',source='recorded-source',dest='recorded-dest';
 sqlite.prepare('INSERT INTO profiles(user_id,spare_enabled,spare_source_id,spare_destination_id,spare_multiplier) VALUES(?,1,?,?,2)').run(owner,source,dest);
 for(const [id,type] of [[source,'bank'],[dest,'savings']]) sqlite.prepare('INSERT INTO accounts(id,user_id,name,type) VALUES(?,?,?,?)').run(id,owner,id,type);
 for(const id of ['recorded-plan','matched-plan']) sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,next_date,auto_post) VALUES(?,?,'Coffee','expense',1234,?,'monthly','2026-09-17',0)").run(id,owner,source);
 await v3.generateOccurrences(owner,base.today);
 await v3.settleOccurrence(owner,'recurring:recorded-plan:2026-09-17',base.today);
 sqlite.prepare("INSERT INTO transactions(id,user_id,type,description,amount_cents,date,account_id) VALUES('existing-match',?,'expense','Already paid',1234,'2026-09-17',?)").run(owner,source);
 sqlite.prepare('UPDATE accounts SET balance_cents=balance_cents-1234 WHERE id=?').run(source);
 await v3.settleOccurrence(owner,'recurring:matched-plan:2026-09-17',base.today,1234,'existing-match');
 assert.deepEqual(sqlite.prepare("SELECT type,amount_cents FROM transactions WHERE user_id=? ORDER BY type").all(owner).map(row=>({...row})),[{type:'expense',amount_cents:1234},{type:'expense',amount_cents:1234},{type:'saving',amount_cents:132}]);
 for(const account of sqlite.prepare('SELECT id,balance_cents FROM accounts WHERE user_id=?').all(owner)) {
  const total=sqlite.prepare("SELECT * FROM transactions WHERE user_id=? AND status='posted' AND (account_id=? OR destination_account_id=?)").all(owner,account.id,account.id).reduce((sum,t)=>sum+(t.destination_account_id===account.id?t.amount_cents:0)-(t.account_id===account.id?t.amount_cents:0),0);
  assert.equal(account.balance_cents,total,account.id);
 }
});
test('A payment made ahead of a later month or plan period counts on its due date',()=>{
 assert.equal(engine.earlyCountsOn('2026-12-21','2027-01-01'),'2027-01-01'); // January's salary paid in December.
 assert.equal(engine.earlyCountsOn('2026-12-21','2026-12-23'),null); // Early within the same month and period.
 assert.equal(engine.earlyCountsOn('2026-12-21','2026-12-23','2027-01-01'),null);
 assert.equal(engine.earlyCountsOn('2026-09-24','2026-09-25','2026-09-25'),'2026-09-25'); // A payday period ends on the due date.
 assert.equal(engine.earlyCountsOn('2027-01-03','2027-01-01'),null); // Late payments count when paid.
 assert.equal(engine.earlyCountsOn('2027-01-01','2027-01-01'),null);
 assert.equal(engine.earlyCountsOn('2026-01-01','2027-01-15'),null); // Never more than a year apart.
 assert.equal(engine.countedOn({date:'2026-12-21',counts_on:'2027-01-01'}),'2027-01-01');
 assert.equal(engine.countedOn({date:'2026-12-21',counts_on:null}),'2026-12-21');
});
test('The plan counts a transaction in the period it counts on, once it has happened',()=>{
 const early=tx('october-rent',50000,{date:'2026-09-17',counts_on:'2026-10-01',committed:1});
 const septemberRent=tx('september-rent',40000,{date:'2026-08-28',counts_on:'2026-09-01',committed:1});
 const lunch=tx('lunch',1500,{date:'2026-08-31',counts_on:'2026-09-01'});
 const september=engine.buildBudget({...base,transactions:[early,septemberRent,lunch]});
 assert.equal(september.totalSpent,41500); // October's rent is not September spending.
 assert.equal(september.commitmentSpent,40000);
 assert.equal(september.everydaySpent,1500);
 assert.equal(september.weekly.spent,0); // Everyday money that left before the period sits on its first day.
 const october=engine.buildBudget({...base,today:'2026-10-02',start:'2026-10-01',end:'2026-11-01',transactions:[early]});
 assert.equal(october.totalSpent,50000);
});
test('Recording a scheduled payment early keeps its real date and counts on its due date',async()=>{
 const owner='early-owner';
 sqlite.prepare("INSERT INTO accounts(id,user_id,name,type,balance_cents) VALUES('early-bank',?,'Bank','bank',100000)").run(owner);
 sqlite.prepare("INSERT INTO v3_periods(id,user_id,start_date,end_date,version_id,funding_cents) VALUES('early-period',?,'2026-08-25','2026-09-25','early-version',0)").run(owner);
 const plan=sqlite.prepare("INSERT INTO recurring_plans(id,user_id,title,type,amount_cents,account_id,frequency,next_date,committed) VALUES(?,?,?,?,?,'early-bank','monthly',?,1)");
 plan.run('early-salary',owner,'Salary','income',150000,'2026-10-01');
 plan.run('early-rent',owner,'Rent','expense',50000,'2026-09-20');
 plan.run('early-bill',owner,'Phone','expense',2000,'2026-09-25');
 await v3.generateOccurrences(owner,base.today);
 const posted=planId=>sqlite.prepare('SELECT date,counts_on,amount_cents FROM transactions WHERE user_id=? AND recurring_plan_id=? ORDER BY date').all(owner,planId).map(row=>({...row}));
 await v3.settleOccurrence(owner,'recurring:early-salary:2026-10-01',base.today);
 assert.deepEqual(posted('early-salary'),[{date:base.today,counts_on:'2026-10-01',amount_cents:150000}]);
 assert.equal(sqlite.prepare("SELECT balance_cents n FROM accounts WHERE id='early-bank'").get().n,250000); // The balance moves now.
 assert.equal(sqlite.prepare("SELECT next_date n FROM recurring_plans WHERE id='early-salary'").get().n,'2026-11-01'); // October's salary is not expected again.
 await v3.settleOccurrence(owner,'recurring:early-rent:2026-09-20',base.today);
 assert.deepEqual(posted('early-rent'),[{date:base.today,counts_on:null,amount_cents:50000}]); // Same month and period.
 await v3.settleOccurrence(owner,'recurring:early-bill:2026-09-25','2026-09-24');
 assert.deepEqual(posted('early-bill'),[{date:'2026-09-24',counts_on:'2026-09-25',amount_cents:2000}]); // Next payday period.
 // Matching money already recorded keeps its date and gains the due date.
 sqlite.prepare("INSERT INTO transactions(id,user_id,account_id,type,description,amount_cents,date) VALUES('early-recorded',?,'early-bank','income','Salary',150000,?)").run(owner,base.today);
 await v3.settleOccurrence(owner,'recurring:early-salary:2026-11-01',base.today,150000,'early-recorded');
 assert.deepEqual({...sqlite.prepare("SELECT date,counts_on,recurring_plan_id FROM transactions WHERE id='early-recorded'").get()},{date:base.today,counts_on:'2026-11-01',recurring_plan_id:'early-salary'});
});
