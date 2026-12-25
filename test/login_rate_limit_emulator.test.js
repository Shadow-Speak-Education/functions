"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { before, after, test } = require("node:test");
const admin = require("firebase-admin");
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const { doc, setDoc, getDocs, collection } = require("firebase/firestore");
const { runLoginGate, isAcceptableTeacherPassword, WINDOW_MS } = require("../login_rate_limit");

const projectId = "demo-listening-1225";
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8816");
assert.ok(process.env.H1_RULES_FILE);
let app, db, env;
const epoch = 1804000000000;
let sequence = 0;
function fixture(role, identity, method, school = "verified-school", now = epoch) {
  const tag = ++sequence;
  return (outcome) => runLoginGate({
    db, role, now: () => now,
    req: {auth:{uid:"dummy-"+tag}, data:{schoolCode:method}, rawRequest:{ip:"192.0.2.4"}},
    authenticate:async ({ onAccountAttempt })=>{
      await onAccountAttempt(school, identity);
      if(outcome===false) throw Object.assign(new Error("dummy sign-in rejected"),{code:"permission-denied"});
      return {ok:true};
    },
  });
}
const rejects = (p,code) => assert.rejects(p,{code});
before(async()=>{
  env=await initializeTestEnvironment({projectId,firestore:{rules:fs.readFileSync(process.env.H1_RULES_FILE,"utf8")}});
  app=admin.initializeApp({projectId});
  db=app.firestore();
});
after(async()=>{await app?.delete();await env?.cleanup();});

test("a real student can sign in; five rejected sign-ins start a 15-minute lock",async()=>{
  const signIn=fixture("student","s-limit","school-code");
  assert.deepEqual(await signIn(true),{ok:true});
  for(let i=0;i<5;i++){
    await rejects(fixture("student","s-limit",i%2?"school-code":"school-document-id")(false),"permission-denied");
  }
  await rejects(fixture("student","s-limit","different-login-method")(true),"resource-exhausted");
  await rejects(fixture("student","s-limit","school-code","verified-school",epoch+WINDOW_MS-1)(true),"resource-exhausted");
  assert.deepEqual(await fixture("student","s-limit","school-code","verified-school",epoch+WINDOW_MS)(true),{ok:true});
});

test("teacher account limit is stricter; a different school is unaffected",async()=>{
  for(let i=0;i<4;i++)await rejects(fixture("teacher","t-limit","school-code")(false),"permission-denied");
  await rejects(fixture("teacher","t-limit","school-code")(true),"resource-exhausted");
  assert.deepEqual(await fixture("teacher","t-limit","other-code","other-school")(true),{ok:true});
});

test("parallel admissible attempts cannot exceed the budget",async()=>{
  const results=await Promise.allSettled(Array.from({length:9},()=>fixture("student","s-parallel","school-code")(false)));
  assert.equal(results.filter(r=>r.reason?.code==="permission-denied").length,5);
  assert.equal(results.filter(r=>r.reason?.code==="resource-exhausted").length,4);
});

test("rate counters are inaccessible to students and guests and contain no raw keys",async()=>{
  const bucket=await db.collection("loginRateLimits").get();
  assert.ok(bucket.size>0);
  for(const d of bucket.docs){
    assert.match(d.id,/^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(d.data()).sort(),["blockUntilMs","count","expiresAt","startedAtMs"]);
  }
  for(const c of [env.authenticatedContext("dummy-student"),env.unauthenticatedContext()]){
    const client=c.firestore();
    await assertFails(getDocs(collection(client,"loginRateLimits")));
    await assertFails(setDoc(doc(client,"loginRateLimits","fake"),{count:0}));
  }
});

test("new teacher passwords reject short or ID-equivalent values",()=>{
  assert.equal(isAcceptableTeacherPassword("short",["teacher-id"]),false);
  assert.equal(isAcceptableTeacherPassword(" TEACHER-LOGIN-01 ",["teacher-login-01"]),false);
  assert.equal(isAcceptableTeacherPassword("local-only-valid-passphrase",["teacher-login-01"]),true);
});

test("App Check can be enforced only after a client rollout; then it rejects a missing token",async()=>{
  process.env.LOGIN_APP_CHECK_REQUIRED="true";
  try {
    await rejects(fixture("student","app-check","school-code")(true),"failed-precondition");
    const result=await runLoginGate({
      db, role:"student", now:()=>epoch,
      req:{auth:{uid:"app-check-present"},app:{appId:"fixture-verified"}},
      authenticate:async()=>({ok:true}),
    });
    assert.deepEqual(result,{ok:true});
  } finally {
    delete process.env.LOGIN_APP_CHECK_REQUIRED;
  }
});
