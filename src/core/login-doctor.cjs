'use strict';
const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
const {systemProxy}=require('./system-proxy.cjs');
const {extractValidationUrl,saveValidationUrl}=require('./oauth-url.cjs');

const RULES=[
  {id:'location_restricted',pattern:/user location is not supported|"reason"\s*:\s*"unsupported_location"|your location is not eligible for this service/i,
    message:'The log shows a provider location restriction (HTTP 400/403). This is not classified as a transport bug. No route, DNS, or client-profile changes were made; contact official support.',
    messageRu:'В журнале региональное ограничение провайдера (HTTP 400/403). Это не классифицируется как сбой соединения. Маршрут, DNS и профиль клиента не изменялись; обратитесь в официальную поддержку.'},
  {id:'account_location',pattern:/your current account is not eligible for gemini code assist for individuals|not currently available in your location/i,
    message:'The log shows that this account is not eligible for Gemini Code Assist for individuals or is not currently available in your location. This is an account/region restriction, not a transport bug. No login, token, or account data was changed; sign in with a region-compatible account or contact official support.',
    messageRu:'В журнале указано, что аккаунт не подходит для Gemini Code Assist for individuals или недоступен в текущем регионе. Это ограничение аккаунта/региона, а не сбой соединения. Вход, токены и данные аккаунта не менялись; войдите в аккаунт, совместимый с регионом, или обратитесь в поддержку.'},
  {id:'access_denied',pattern:/LOCATION_NOT_ELIGIBLE|region_unavailable|location.{0,50}not eligible|permission_denied|unauthorized_client_error/i,
    message:'The service reported an explicit access or eligibility denial. This is not classified as a transport bug. Contact support or your administrator; this check makes no route or client-profile changes.',
    messageRu:'Сервис явно отказал в доступе или доступности. Это не классифицируется как сбой соединения. Обратитесь в поддержку/к администратору; эта проверка не меняет маршрут или профиль клиента.'},
  {id:'certificate',pattern:/ERR_CERT_|CERT_HAS_EXPIRED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY|certificate verify failed/i,
    message:'A certificate validation error was logged. Check system time and your network administrator’s trusted certificate setup. TLS verification is not disabled.',
    messageRu:'В журнале ошибка проверки сертификата. Проверьте время Windows и доверенные сертификаты у администратора сети. Проверка TLS не отключается.'},
  {id:'connection',pattern:/TLS handshake timeout|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|connect: connection refused|proxyconnect|Google account request (?:failed|was canceled|canceled)|oauth.{0,100}timed out/i,
    message:'A connection, DNS, proxy, or timeout error was logged. Review the selected network configuration and verify your approved proxy client is running; no connection attempts are made by this check.',
    messageRu:'В журнале сбой соединения, DNS, прокси или таймаут. Проверьте настройки сети и работу разрешённого прокси-клиента. Эта проверка сама не делает сетевых запросов.'},
  {id:'callback',pattern:/EADDRINUSE|address already in use|cannot bind|oauth.{0,60}(?:state mismatch|invalid state)|callback.{0,60}(?:failed|error|timeout)/i,
    message:'A local callback/binding error was logged. Finish or cancel the old sign-in attempt, exit duplicate Antigravity windows, then start a fresh sign-in from the app. OAuth state is never bypassed.',
    messageRu:'В журнале сбой локального callback/привязки порта. Завершите или отмените старую попытку входа, закройте дубли приложения и начните вход заново из Antigravity. Проверка OAuth state не обходится.'},
  {id:'expired_session',pattern:/invalid_grant|invalid_token|token.{0,35}expired|refresh token.{0,40}(?:invalid|revoked)/i,
    message:'An expired/revoked session was logged. Sign out and sign back in using the app’s normal account flow. This manager does not read, replace, or delete Google tokens/cookies.',
    messageRu:'В журнале истёкшая/отозванная сессия. Выйдите и войдите заново штатным способом в приложении. Менеджер не читает, не заменяет и не удаляет Google-токены/cookie.'},
];

function classifySignInLog(log){
  const lines=String(log||'').split(/\r?\n/).slice(-1500);
  const successful=lines.findLastIndex(l=>/Auth succeeded|rpc=get_auth_status valid=true/i.test(l));
  const fresh=lines.slice(successful+1);
  const findings=RULES.filter(rule=>fresh.some(line=>rule.pattern.test(line))).map(({id,message,messageRu})=>({id,message,messageRu}));
  // The verification URL may appear anywhere near VALIDATION_REQUIRED, including
  // before the latest successful session boundary, so scan the whole log tail.
  const validationUrl=extractValidationUrl(lines.join('\n'));
  return {successfulSessionSeen:successful>=0,findings,validationUrl};
}

function signInReport({log='',systemProxyPresent=false,lsProxyPresent=false,logAvailable=true}={}){
  const analysis=classifySignInLog(log);const checks=[];
  const add=(name,nameRu,status,message,messageRu)=>checks.push({name,nameRu,status,message,messageRu});
  if(!logAvailable)add('Local log','Локальный журнал','info','The recent application log is unavailable. No sign-in diagnosis can be confirmed.','Свежий журнал приложения недоступен. Подтвердить причину сбоя входа нельзя.');
  add('Latest session evidence','Последние данные о сессии',analysis.successfulSessionSeen?'ok':'info',
    analysis.successfulSessionSeen?'The recent log contains a successful account session. This does not test every account operation.':'No recent successful session was found. This alone does not prove an authentication failure.',
    analysis.successfulSessionSeen?'В свежем журнале есть успешная сессия аккаунта. Это не проверка всех операций с аккаунтом.':'Свежая успешная сессия не найдена. Само по себе это не доказывает ошибку входа.');
  for(const f of analysis.findings)add(f.id,f.id,'warning',f.message,f.messageRu);
  if(analysis.validationUrl)add('validation_url','validation_url','ok',
    'A full OAuth verification URL was extracted from the local log and saved locally. Open it in your browser to finish sign-in; account secrets are not included.',
    'Полный OAuth URL подтверждения извлечён из локального журнала и сохранён локально. Откройте его в браузере, чтобы завершить вход; секреты аккаунта не показываются.');
  if(!analysis.findings.length&&logAvailable)add('Current failures','Текущие ошибки','ok','No classified sign-in failure was found after the latest successful session in the inspected tail. An unobserved bug cannot be claimed fixed.',
    'В проверенном хвосте после последней успешной сессии не найдено классифицированного сбоя входа. Нельзя утверждать, что невоспроизведённый баг исправлен.');
  add('Proxy separation','Разделение прокси','info',systemProxyPresent?'A system proxy is configured. The bridge retains normal Google metadata routing; provider relays do not intercept the browser OAuth callback. Local loopback proxies and custom DNS are supported when configured explicitly.':'No system proxy was detected. Local loopback proxies, custom DNS, and the normal OAuth/verification URL flow can be configured explicitly; the manager does not silently rewrite system network settings.',
    systemProxyPresent?'Настроен системный прокси. Мост сохраняет штатную маршрутизацию метаданных Google; релеи провайдеров не перехватывают OAuth callback браузера. Локальный прокси и свой DNS поддерживаются при явной настройке.':'Системный прокси не найден. Локальный прокси, свой DNS и штатный OAuth-поток с URL подтверждения доступны при явной настройке; менеджер не меняет системные сетевые параметры скрытно.');
  if(lsProxyPresent)add('External network setting','Внешняя настройка сети','info','An external language-server proxy setting is present. It is not overwritten.','Присутствует внешняя настройка прокси language server. Она не перезаписывается.');
  add('Account integrity','Целостность аккаунта','ok','Cookies, tokens, certificates, hosts/DNS files, and account entitlements are not silently modified. Only fixed-category log findings and a validated OAuth verification URL are handled locally.',
    'Cookie, токены, сертификаты, файлы hosts/DNS и права аккаунта не изменяются скрытно. Локально обрабатываются только фиксированные категории находок и проверенный OAuth URL подтверждения.');
  return {ok:!analysis.findings.length,checks,actions:[
    {id:'normal-retry',title:'Retry the normal sign-in flow',titleRu:'Повторить штатный вход',detail:'Use Antigravity’s own sign-in button; complete the browser prompt yourself. No token pasting is required.',detailRu:'Используйте кнопку входа в Antigravity и сами завершите запрос в браузере. Вставлять токены не требуется.'},
    {id:'time',title:'Check Windows date and time',titleRu:'Проверить дату и время Windows',detail:'Use automatic date/time and the correct timezone. This audit cannot measure clock drift without an external time source.',detailRu:'Включите автоматическую дату/время и правильный часовой пояс. Без внешнего источника эта проверка не измеряет сдвиг часов.'},
    {id:'support',title:'Official support',titleRu:'Официальная поддержка',detail:'For an explicit eligibility denial or a reproducible app bug, contact official support. Do not disable TLS validation or delete the full application data folder.',detailRu:'При явном отказе доступности или воспроизводимом баге обратитесь в поддержку. Не отключайте TLS и не удаляйте всю папку данных приложения.'},
  ],notes:['Read-only local diagnostics; no browser, OAuth flow or provider endpoint is contacted.'],...(analysis.validationUrl?{validationUrl:analysis.validationUrl}:{})};
}

function readTail(file,maxBytes=512*1024){
  const fd=fs.openSync(file,'r');try{const size=fs.fstatSync(fd).size;const bytes=Buffer.alloc(Math.min(size,maxBytes));fs.readSync(fd,bytes,0,bytes.length,Math.max(0,size-bytes.length));return bytes.toString('utf8');}finally{fs.closeSync(fd);}
}
function diagnoseSignIn({environment=process.env,logPath,directory}={}){
  const base=environment.APPDATA||path.join(os.homedir(),'AppData','Roaming');
  let log='';let logAvailable=true;
  try{log=readTail(logPath||path.join(base,'Antigravity','logs','language_server.log'));}catch{logAvailable=false;}
  const report=signInReport({log,logAvailable,systemProxyPresent:Boolean(systemProxy(environment)),lsProxyPresent:Boolean(environment.AG_LS_PROXY)});
  if(report.validationUrl){try{saveValidationUrl(report.validationUrl,{directory});}catch{/* Persistence is best effort; the extracted URL stays in the report. */}}
  return report;
}
module.exports={diagnoseSignIn,signInReport,classifySignInLog};
