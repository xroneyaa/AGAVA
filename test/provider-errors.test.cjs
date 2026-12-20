'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { normalizeProviderError } = require('../src/core/compat-errors.cjs');
const { startRouter } = require('../src/core/router.cjs');
const { startRelay } = require('../src/core/relay.cjs');
const { normalizeIdeTheme, contrast, DEFAULT_THEME, themeSnapshotScript } = require('../src/core/ui-theme.cjs');

test('provider 4xx details are bounded after redacting keys, header tokens and URL credentials', () => {
  const message = 'Bad model: opaque-key-123; opaque-header-456; sk-not-a-real-key-789; Bearer bearer-token-012; https://alice:password@example.test/v1?key=query-secret&access_token=token-secret; ' + 'x'.repeat(500);
  const e = normalizeProviderError(400, { error: { code: 'invalid_model', message } }, { apiKey: 'opaque-key-123', headers: { 'x-custom': 'opaque-header-456' } });
  assert.equal(e.status,400); assert.match(e.message,/HTTP 400: invalid_model: Bad model/); assert.ok(e.message.length <= 300);
  assert.doesNotMatch(e.message,/opaque-key|opaque-header|not-a-real-key|bearer-token|alice|password|query-secret|token-secret/);
  assert.match(normalizeProviderError(422,'Invalid field: unsupported model').message,/Invalid field: unsupported model/);
});

test('context overflow detection recognizes code, English, Russian and Chinese without treating quota as context', () => {
  for (const [status,body] of [[400,{ error:{ code:'context_length_exceeded',message:'Request too large' } }],
    [413,{ error:{ message:'maximum context length is 270000 tokens' } }],
    [422,{ error:{ message:'too many tokens' } }],
    [400,{ error:{ message:'模型限制 27 万 token，请缩短输入' } }],
    [400,{ error:{ message:'Превышен лимит токенов контекста' } }]]) {
    const e=normalizeProviderError(status,body); assert.equal(e.status,400); assert.equal(e.geminiStatus,'INVALID_ARGUMENT');
    assert.match(e.message,/The input token count exceeds the maximum number of tokens/); assert.ok(e.message.length<=300);
  }
  assert.equal(normalizeProviderError(429,{ error:{ code:'quota_exceeded',message:'Insufficient quota' } }).geminiStatus,undefined);
});

for (const viaRelay of [false,true]) test('router ' + (viaRelay ? 'through local relay' : 'direct') + ' returns safe provider 400 and Gemini context errors without retries', async t => {
  let calls=0, status=400, error={ code:'invalid_model', message:'Unsupported model. opaque-key-123 https://alice:secret@example.test?token=private-token' };
  const server=http.createServer((req,res)=>{ calls++; req.resume(); res.writeHead(status,{'content-type':'application/json','content-encoding':'gzip'}); res.end(zlib.gzipSync(JSON.stringify({error}))); });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  let baseUrl='http://127.0.0.1:' + server.address().port + '/v1';
  if(viaRelay){ const relay=await startRelay({upstreamBaseUrl:baseUrl,credentials:()=>({apiKey:'opaque-key-123'})});t.after(relay.close);baseUrl=relay.url; }
  const router=await startRouter({loadModels:()=>[{id:'safe-error',model:'model',baseUrl,apiMode:'chat',apiKey:'opaque-key-123',maxOutputTokens:4096}]});t.after(router.close);
  const generate=()=>fetch(router.cloudUrl+'/v1internal:streamGenerateContent',{method:'POST',body:JSON.stringify({model:'bridge-safe-error',request:{contents:[{role:'user',parts:[{text:'Hello'}]}]}})});
  let response=await generate(), result=await response.json();assert.equal(response.status,400);assert.match(result.error.message,/Unsupported model/);
  assert.doesNotMatch(JSON.stringify(result),/opaque-key|alice|secret|private-token/);assert.equal(calls,1);
  for(const upstreamStatus of [400,413,422]){
    status=upstreamStatus;error={code:'context_length_exceeded',message:'maximum context length is 270000 tokens; opaque-key-123'};
    response=await generate();result=await response.json();assert.equal(response.status,400);assert.equal(result.error.code,400);assert.equal(result.error.status,'INVALID_ARGUMENT');
    assert.match(result.error.message,/The input token count exceeds the maximum number of tokens/);assert.match(result.error.message,/270000/);assert.doesNotMatch(result.error.message,/opaque-key/);
  }
  assert.equal(calls,4);
});

test('auto theme validation rejects transparent and unsafe values, with contrast on light and dark surfaces',()=>{
  assert.equal(normalizeIdeTheme().background,DEFAULT_THEME.background);
  assert.equal(normalizeIdeTheme({background:'transparent',panel:'rgba(0,0,0,0)',accent:'url(secret)',font:'x; color:red'}).font,DEFAULT_THEME.font);
  for(const input of [{background:'#ffffff',sidebar:'#f4f4f4',panel:'#eeeeee',foreground:'#fafafa',muted:'#ffffff',accent:'#f0f0f0',onAccent:'#ffffff'},
    {background:'#111111',sidebar:'#181818',panel:'#222222',foreground:'#191919',muted:'#222222',accent:'#202020',onAccent:'#202020'}]){
    const theme=normalizeIdeTheme(input);
    for(const surface of [theme.background,theme.sidebar,theme.panel]){assert.ok(contrast(theme.foreground,surface)>=4.5);assert.ok(contrast(theme.muted,surface)>=3);}
    assert.ok(contrast(theme.accent,theme.onAccent)>=4.5);
  }
  assert.match(themeSnapshotScript,/getComputedStyle/);assert.match(themeSnapshotScript,/button/);assert.match(themeSnapshotScript,/fontFamily/);
});
