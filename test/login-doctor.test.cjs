'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {signInReport,classifySignInLog,diagnoseSignIn}=require('../src/core/login-doctor.cjs');
const {readSavedValidationUrl}=require('../src/core/oauth-url.cjs');
test('new successful session prevents stale authentication errors from being reported as current',()=>{
  const r=classifySignInLog('invalid_grant secret=private\nAuth succeeded, refreshing features\nrpc=get_auth_status valid=true');
  assert.equal(r.successfulSessionSeen,true);assert.deepEqual(r.findings,[]);
});
test('access denial remains distinct from a transport error and never proposes a bypass',()=>{
  const r=signInReport({log:'Auth succeeded\nLOCATION_NOT_ELIGIBLE detected BY PERMISSION_DENIED sk-secret OAuth token=private'});
  assert.equal(r.ok,false);assert.ok(r.checks.some(c=>c.name==='access_denied'));assert.ok(!JSON.stringify(r).includes('sk-secret'));assert.ok(!JSON.stringify(r).includes('token=private'));
  assert.ok(r.checks.some(c=>c.message.includes('no route or client-profile changes')));
});
test('HTTP 400/403 location restriction payloads are classified distinctly and never propose a bypass',()=>{
  for(const log of ['user location is not supported','{"error":{"reason":"unsupported_location"}}','Your location is not eligible for this service.']){
    const r=signInReport({log});
    assert.equal(r.ok,false);
    assert.ok(r.checks.some(c=>c.name==='location_restricted'),log);
    assert.ok(r.checks.some(c=>c.message.includes('No route, DNS, or client-profile changes')));
  }
});
test('personal account location eligibility denials are recognized with explicit rules',()=>{
  for (const log of [
    'Your current account is not eligible for Gemini Code Assist for individuals',
    'Account is not currently available in your location',
  ]) {
    const r = signInReport({ log });
    assert.equal(r.ok, false);
    const finding = r.checks.find(c => c.name === 'account_location');
    assert.ok(finding, log);
    assert.match(finding.message, /account\/region restriction/i);
    assert.ok(r.checks.some(c => c.name === 'account_location' && c.messageRu.includes('аккаунта/региона')));
  }
});
test('network callback certificate and expired-session failures have safe fixed advice',()=>{
  for(const [source,expected] of [['ECONNREFUSED','connection'],['EADDRINUSE','callback'],['SELF_SIGNED_CERT','certificate'],['invalid_grant','expired_session']]){
    const r=classifySignInLog(source);assert.ok(r.findings.some(x=>x.id===expected));
  }
});
test('missing logs never claim a successful login or a repaired bug',()=>{
  const r=signInReport({logAvailable:false});assert.ok(r.checks.some(c=>c.name==='Local log'));assert.equal(r.checks.find(c=>c.name==='Latest session evidence').status,'info');
});
test('full OAuth validation URL is extracted, validated and returned without leaking log secrets',()=>{
  const url='https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture.apps.googleusercontent.com&state=xyz';
  const r=signInReport({log:`VERSION 1\nVALIDATION_REQUIRED validation_url="${url}" token=private sk-secret`});
  assert.equal(r.validationUrl,url);
  assert.ok(r.checks.some(c=>c.name==='validation_url'));
  const text=JSON.stringify(r);
  assert.ok(!text.includes('token=private'));assert.ok(!text.includes('sk-secret'));
  const rejected=signInReport({log:'VALIDATION_REQUIRED validation_url="https://evil.example/x"'});
  assert.equal(rejected.validationUrl,undefined);
  assert.equal(rejected.checks.some(c=>c.name==='validation_url'),false);
});
test('diagnoseSignIn saves the extracted verification URL locally',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-login-doctor-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const logPath=path.join(directory,'language_server.log');
  const url='https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture.apps.googleusercontent.com&state=xyz';
  fs.writeFileSync(logPath,`VALIDATION_REQUIRED validation_url="${url}"\n`);
  const report=diagnoseSignIn({environment:{APPDATA:directory},logPath,directory});
  assert.equal(report.validationUrl,url);
  assert.equal(readSavedValidationUrl({directory}),url);
});
test('stale hard blocks on local proxy, custom DNS and OAuth settings are removed',()=>{
  const withProxy=signInReport({log:'',systemProxyPresent:true});
  const text=JSON.stringify(withProxy);
  assert.ok(!text.includes('does not change global Windows proxy or OAuth settings'));
  assert.ok(!text.includes('host/DNS settings'));
  assert.ok(text.includes('Local loopback proxies and custom DNS are supported when configured explicitly'));
  assert.ok(JSON.stringify(signInReport({log:''})).includes('Local loopback proxies, custom DNS'));
});
