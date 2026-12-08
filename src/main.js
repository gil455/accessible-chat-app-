import { Capacitor, registerPlugin } from '@capacitor/core';
const PcmSpeech = registerPlugin('PcmSpeech');
import { Haptics } from '@capacitor/haptics';
import { KeepAwake } from '@capacitor-community/keep-awake';
import { SpeechRecognition } from '@capacitor-community/speech-recognition';
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { Peer } from 'peerjs';
import TURN_RAW from './turn.json';
const TURN = TURN_RAW.filter(t => t && t.username && t.credential);

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const NATIVE = Capacitor.isNativePlatform();
const WEBSR = window.SpeechRecognition || window.webkitSpeechRecognition;
const PFX = 'accchat-il-v1-';
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? (Array.isArray(d) ? JSON.parse(v) : { ...d, ...JSON.parse(v) }) : (Array.isArray(d) ? [...d] : { ...d }); } catch { return Array.isArray(d) ? [] : { ...d }; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};
const timeStr = t => new Date(t).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });

/* ---------- on-screen diagnostics ---------- */
const LOG = [];
function watchIce(conn) {
  setTimeout(() => { const pc = conn.peerConnection; if (!pc) return;
    const seen = new Set();
    pc.addEventListener('icecandidate', e => { const c = e.candidate; if (!c || seen.has(c.type)) return; seen.add(c.type); log('נמצא נתיב: ' + c.type + (c.address ? ' ' + c.address : '')); });
  }, 0);
}
function log(t) {
  LOG.push(new Date().toLocaleTimeString('he-IL') + '  ' + t); if (LOG.length > 60) LOG.shift();
  document.querySelectorAll('.diag pre').forEach(p => p.textContent = LOG.slice().reverse().join('\n'));
}
window.addEventListener('error', e => log('JS error: ' + e.message));
window.addEventListener('unhandledrejection', e => log('Promise error: ' + (e.reason && (e.reason.message || e.reason))));

/* ---------- settings ---------- */
let me = store.get('acc-me', { role: 'none', code: '', name: 'צד א\'', lang: 'he-IL' });
if (!me.code) { me.code = String(Math.floor(100000 + Math.random() * 900000)); store.set('acc-me', me); }
let contacts = store.get('acc-contacts', []);
let bset = store.get('acc-b', { size: 64, contrast: 'yb', mode: 'all', speed: 450 });
const FLAGS = [
  ['ring', 'התראת שיחה נכנסת חזקה', 'מסך מלא מהבהב, רטט וצלצול, וכפתור "ענה" ענק.'],
  ['cues', 'רטט והבהוב כשצד א\' מתחיל ומסיים לדבר', 'בטלפון של צד ב\'.'],
  ['stable', 'תמליל יציב', 'צד ב\' רואה רק משפטים סופיים, בלי טקסט "קופץ".'],
  ['meter', 'מד עוצמת קול', 'צד ב\' רואה שהקול שלו נקלט, צד א\' רואה שמגיע קול.'],
  ['btts', 'הקלדה עם הקראה לצד ב\'', 'צד ב\' מקליד, והטקסט מוקרא בקול אצל צד א\'.']
];
let flags = store.get('acc-flags', { ring: true, cues: true, stable: true, meter: true, btts: true });

/* ---------- device helpers ---------- */
async function vib(pattern) {
  const p = Array.isArray(pattern) ? pattern : [pattern];
  if (!NATIVE) { try { navigator.vibrate && navigator.vibrate(p); } catch {} return; }
  for (let i = 0; i < p.length; i++) { if (i % 2 === 0) { try { await Haptics.vibrate({ duration: p[i] }); } catch {} } await sleep(p[i]); }
}
async function speak(text) {
  try {
    if (NATIVE) await TextToSpeech.speak({ text, lang: me.lang, rate: 1, volume: 1 });
    else { const u = new SpeechSynthesisUtterance(text); u.lang = me.lang; speechSynthesis.speak(u); }
  } catch {}
}
function awake(on) { try { (on ? KeepAwake.keepAwake() : KeepAwake.allowSleep()).catch(() => {}); } catch {} }
let actxObj = null;
function actx() { if (!actxObj) { try { actxObj = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } } if (actxObj.state === 'suspended') actxObj.resume().catch(() => {}); return actxObj; }
document.addEventListener('pointerdown', () => actx(), { passive: true });
function meter(stream, el, onLevel) {
  const c = actx(); if (!c) return () => {};
  const src = c.createMediaStreamSource(stream), an = c.createAnalyser(); an.fftSize = 512; src.connect(an);
  const buf = new Uint8Array(an.fftSize); let stop = false;
  const tick = () => { if (stop) return; an.getByteTimeDomainData(buf); let s = 0; for (const v of buf) { const x = (v - 128) / 128; s += x * x; }
    const lvl = Math.min(1, Math.sqrt(s / buf.length) * 5); el.style.setProperty('--lvl', lvl.toFixed(3)); onLevel && onLevel(lvl); requestAnimationFrame(tick); };
  tick(); return () => { stop = true; el.style.setProperty('--lvl', 0); try { src.disconnect(); } catch {} };
}

/* ---------- connection (PeerJS: free public signalling, WebRTC data channel + audio) ---------- */
let peer = null, peerOpen = false;
let reconnT = null, reconnDelay = 2000;
function scheduleReconnect(why) {
  if (reconnT) return;
  log('ינסה להתחבר שוב בעוד ' + Math.round(reconnDelay / 1000) + ' שניות (' + why + ')');
  reconnT = setTimeout(() => { reconnT = null; connectPeer(); }, reconnDelay);
  reconnDelay = Math.min(reconnDelay * 2, 30000);
}
function connectPeer() {
  clearTimeout(reconnT); reconnT = null;
  if (peer) { const old = peer; peer = null; try { old.destroy(); } catch {} }
  peerOpen = false; setConnStatus();
  const p = new Peer(PFX + me.code, { debug: 1, config: { iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    ...TURN,
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' }
  ] }, ...store.get('acc-peercfg', {}) });
  peer = p;
  const mine = () => peer === p;
  p.on('open', id => { if (!mine()) return; peerOpen = true; reconnDelay = 2000; log('מחובר לשרת. מזהה: ' + id + (TURN.length ? ' · ממסר מוגדר' : ' · אין ממסר')); setConnStatus(); });
  p.on('disconnected', () => { if (!mine()) return; peerOpen = false; setConnStatus(); log('התנתק מהשרת'); scheduleReconnect('ניתוק'); });
  p.on('close', () => { if (!mine()) return; peerOpen = false; setConnStatus(); });
  p.on('error', err => {
    if (!mine()) return;
    log('שגיאה: ' + err.type + ' · ' + (err.message || ''));
    if (err.type === 'peer-unavailable') { if (me.role === 'a' && A.state !== 'idle') { aEnd(); aNote('צד ב\' לא מחובר כרגע. בדקו שהאפליקציה פתוחה אצלו ושהקוד נכון.'); } return; }
    if (['unavailable-id', 'network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) { peerOpen = false; setConnStatus(); scheduleReconnect(err.type); }
  });
  p.on('connection', conn => { if (!mine()) return; me.role === 'b' ? bIncoming(conn) : conn.on('open', () => conn.close()); });
  p.on('call', call => { if (!mine()) return; me.role === 'a' ? aIncomingAudio(call) : call.close(); });
}
window.addEventListener('online', () => { if (!peerOpen) { reconnDelay = 2000; connectPeer(); } });
function setConnStatus() {
  if (me.role === 'a' && A.state === 'idle') { $('aStatus').textContent = peerOpen ? 'מוכן' : 'אין חיבור'; $('aStatus').className = 'pill' + (peerOpen ? '' : ' off'); }
  if (me.role === 'b' && B.state === 'idle') { $('bStatus').textContent = peerOpen ? 'מוכן' : 'אין חיבור'; $('bConn').textContent = peerOpen ? 'מחובר. אפשר להתקשר אליך.' : 'אין חיבור לאינטרנט. מנסה שוב…'; }
}

/* ---------- shared display renderer ---------- */
function displayHTML(items, interim, s, word) {
  const showInterim = !flags.stable && interim;
  if (!items.length && !showInterim && !word) return '<p class="empty">ממתין לדיבור של צד א\'…</p>';
  if (s.mode === 'word') return `<p>${esc(word || '')}</p>`;
  const list = s.mode === 'sentence' ? items.slice(-1) : items.slice(-150);
  return list.map((it, i) => `<p class="${s.mode === 'all' && i < list.length - 1 ? 'old' : ''}">${esc(it.text)}</p>`).join('')
    + (showInterim ? `<p class="interim">${esc(interim)}</p>` : '');
}

/* ================= SIDE A ================= */
const A = { state: 'idle', conn: null, call: null, items: [], interim: '', want: false, speaking: false, bset: { ...bset }, peerName: '' };
function aNote(t) { $('aNote').textContent = t || ''; }
function aSend(m) { if (A.conn && A.conn.open) try { A.conn.send(m); } catch {} }
function renderContacts() {
  $('aContacts').innerHTML = contacts.length ? contacts.map((c, i) => `<div class="contact"><button class="call pri" data-i="${i}">${esc(c.name)} <span>${esc(c.code)}</span></button><button class="del" data-i="${i}" aria-label="מחק את ${esc(c.name)}">מחק</button></div>`).join('')
    : '<p class="small">עוד אין אנשי קשר. בקשו מצד ב\' את הקוד שמופיע אצלו במסך, והוסיפו אותו כאן.</p>';
}
function aSetState(s) {
  A.state = s; document.body.classList.toggle('incall', s !== 'idle');
  if (s === 'idle') { setConnStatus(); awake(false); }
  else { $('aStatus').textContent = s === 'ringing' ? 'מחייג…' : 'בשיחה'; $('aStatus').className = 'pill' + (s === 'in' ? ' in' : ''); awake(true); }
  $('aWith').textContent = s === 'ringing' ? 'מתקשר אל ' + A.peerName + '…' : s === 'in' ? 'בשיחה עם ' + A.peerName : '';
  $('aMic').disabled = s !== 'in';
}
function aEnd() {
  stopRec(); clearTimeout(A.ringT); clearTimeout(A.openT);
  if (A.call) { try { A.call.close(); } catch {} A.call = null; }
  if (A.conn) { const c = A.conn; A.conn = null; try { c.close(); } catch {} }
  if (A.stopMeter) { A.stopMeter(); A.stopMeter = null; }
  stopAStream();
  $('aAudio').srcObject = null; A.speaking = false; resetAudio(); aSetState('idle');
}
function aCall(c) {
  if (!peerOpen) { aNote('אין חיבור לאינטרנט כרגע.'); return; }
  aNote(''); actx(); A.peerName = c.name; A.items = []; A.interim = ''; $('aFromB').innerHTML = ''; renderA();
  log('מתקשר אל ' + PFX + c.code);
  let conn;
  try { conn = peer.connect(PFX + c.code, { reliable: true }); }
  catch (e) { log('שגיאה בפתיחת חיבור: ' + (e.message || e)); aNote('שגיאה בפתיחת החיבור. שלחו לי את "מצב חיבור".'); return; }
  if (!conn) { aNote('אין חיבור לשרת כרגע.'); return; }
  A.conn = conn; aSetState('ringing');
  conn.on('iceStateChanged', st => { log('ICE: ' + st); if (st === 'failed' || st === 'disconnected') aNote('החיבור הישיר בין הטלפונים נכשל. פתחו את "מצב חיבור" למטה ושלחו לי צילום מסך.'); });
  watchIce(conn);
  conn.on('error', err => log('שגיאת חיבור: ' + (err.type || '') + ' ' + (err.message || err)));
  conn.on('open', () => { log('ערוץ פתוח, שולח צלצול'); conn.send({ type: 'ring', name: me.name || 'צד א\'' }); });
  A.openT = setTimeout(() => { if (A.conn === conn && !conn.open) { log('הערוץ לא נפתח תוך 20 שניות'); aNote('לא נפתח חיבור ישיר בין הטלפונים. פתחו את "מצב חיבור" ושלחו לי צילום מסך.'); } }, 20000);
  conn.on('data', m => { if (A.conn === conn) aData(m); });
  conn.on('close', () => { if (A.conn === conn) { aEnd(); aNote('השיחה הסתיימה.'); } });
  A.ringT = setTimeout(() => { if (A.state === 'ringing') { aSend({ type: 'hangup' }); aEnd(); aNote('אין מענה.'); } }, 45000);
}
function aData(m) {
  log('התקבל: ' + m.type);
  switch (m.type) {
    case 'answer': clearTimeout(A.ringT); aSetState('in'); break;
    case 'decline': aEnd(); aNote('צד ב\' דחה את השיחה.'); break;
    case 'busy': aEnd(); aNote('צד ב\' בשיחה אחרת.'); break;
    case 'hangup': aEnd(); aNote('צד ב\' ניתק.'); break;
    case 'bset': A.bset = { ...A.bset, ...m.s }; renderA(); break;
    case 'btext': addBText(String(m.text || '')); break;
  }
}
function aIncomingAudio(call) {
  log('התקבל ערוץ קול');
  if (A.state === 'idle' || !A.conn || call.peer !== A.conn.peer) { call.close(); return; }
  A.call = call;
  A.voice = store.get('acc-avoice', { on: true }).on;
  getMic().then(() => {
    if (A.call !== call) { stopAStream(); return; }
    call.answer(A.sendTrack ? new MediaStream([A.sendTrack]) : undefined); updVoice();
    if (A.sendTrack) log('הקול שלי נשלח לצד ב\'');
  });
  call.on('stream', st => { const au = $('aAudio'); au.srcObject = st; au.volume = 1; au.play().catch(() => {}); A.speaker = store.get('acc-aspk', { on: true }).on; updSpk(); routeAudio(A.speaker); setTimeout(() => routeAudio(A.speaker), 1500); if (A.stopMeter) A.stopMeter(); A.stopMeter = meter(st, $('aInLvl')); });
}
/* One microphone capture serves both the call (a cloned track) and the transcription (raw PCM sent to Android's recognizer). */
const MIC = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
async function getMic() {
  if (A.stream && A.stream.getAudioTracks().some(t => t.readyState === 'live')) return A.stream;
  try {
    A.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
    const old = A.sendTrack; A.sendTrack = A.stream.getAudioTracks()[0].clone(); A.sendTrack.enabled = A.voice !== false;
    if (old) { try { old.stop(); } catch {} }
    const sender = A.call && A.call.peerConnection && A.call.peerConnection.getSenders().find(x => !x.track || x.track.kind === 'audio');
    if (sender) { try { await sender.replaceTrack(A.sendTrack); } catch {} }
  } catch (e) { A.stream = null; log('אין מיקרופון: ' + (e.name || e)); }
  updVoice(); return A.stream;
}
function releaseMic() {
  const sender = A.call && A.call.peerConnection && A.call.peerConnection.getSenders().find(x => x.track && x.track.kind === 'audio');
  if (sender) { try { sender.replaceTrack(null); } catch {} }
  if (A.sendTrack) { A.sendTrack.stop(); A.sendTrack = null; }
  if (A.stream) { A.stream.getTracks().forEach(t => t.stop()); A.stream = null; }
}
/* Loudspeaker + full call volume on phones (WebRTC otherwise plays through the quiet earpiece) */
async function routeAudio(speaker) {
  if (!NATIVE) return;
  try { const v = await PcmSpeech.audioRoute({ speaker, maxVolume: true }); log('קול: ' + (speaker ? 'רמקול' : 'אוזנייה') + ' · עוצמה ' + v.volume + '/' + v.max); }
  catch (e) { log('ניתוב קול נכשל: ' + (e.message || e)); }
}
function resetAudio() { if (NATIVE) PcmSpeech.audioReset().catch(() => {}); }
function stopAStream() { stopPcm(); releaseMic(); updVoice(); }
function updSpk() { const b = $('aSpk'); if (b) b.textContent = A.speaker === false ? 'הקול יוצא מהאוזנייה · לחצו לרמקול' : 'הקול יוצא מהרמקול · לחצו לאוזנייה'; }
function updVoice() {
  const b = $('aVoice'); if (!b) return;
  b.disabled = false; b.setAttribute('aria-pressed', !!A.voice);
  b.textContent = A.halfDuplex && A.want ? 'בזמן תמלול צד ב\' לא שומע אותך (בטלפון הזה)' : A.voice ? 'צד ב\' שומע אותי · לחצו להשתקה' : 'הקול שלי מושתק · לחצו כדי שצד ב\' ישמע';
  b.className = !A.voice ? 'danger' : '';
}
function renderA() {
  $('aLive').textContent = A.interim || '—';
  const s = A.bset, m = $('aMirror');
  m.innerHTML = displayHTML(A.items, A.interim, s.mode === 'word' ? { ...s, mode: 'sentence' } : s);
  m.style.background = { yb: '#000', wb: '#000', bw: '#fff', by: '#ffe600' }[s.contrast] || '#000';
  m.style.color = { yb: '#ffe600', wb: '#fff', bw: '#000', by: '#000' }[s.contrast] || '#ffe600';
}
function setSpeaking(on) { clearTimeout(A.spT); if (A.speaking === on) return; A.speaking = on; aSend({ type: 'speaking', on }); }
function aFinal(text, src) {
  text = String(text || '').trim(); if (!text || A.state !== 'in') return;
  A.interim = ''; const item = { text, src, t: Date.now() }; A.items.push(item); aSend({ type: 'final', item });
  renderA(); clearTimeout(A.spT); A.spT = setTimeout(() => setSpeaking(false), 1200);
}
function aInterim(text) {
  text = String(text || '').trim(); if (text === A.interim || A.state !== 'in') return;
  A.interim = text; renderA(); aSend({ type: 'interim', text }); if (text) setSpeaking(true);
}
function updMic() { $('aMic').textContent = A.want ? 'מקשיב… לחצו לעצירה' : 'התחל לדבר'; $('aMic').classList.toggle('on', A.want); }
/* native Android speech recognizer, restarted after each utterance */
let nativeReady = false;
async function nativeInit() {
  if (nativeReady) return; nativeReady = true;
  await SpeechRecognition.addListener('partialResults', d => { if (!A.accept) return; const t = (d.matches && d.matches[0]) || ''; A.cur = t; aInterim(t); });
  await SpeechRecognition.addListener('listeningState', d => { if (d.status === 'stopped') A.ended = true; else if (d.status === 'started' && A.want) setSpeaking(true); });
}
async function nativeLoop() {
  while (A.want && A.state === 'in') {
    A.cur = ''; A.ended = false; A.accept = true;
    try { await SpeechRecognition.start({ language: me.lang, maxResults: 1, partialResults: true, popup: false }); }
    catch (e) { await sleep(600); continue; }
    const t0 = Date.now();
    while (A.want && !A.ended) {
      await sleep(300);
      if (Date.now() - t0 > 1500) { try { const r = await SpeechRecognition.isListening(); if (!r.listening) break; } catch {} }
    }
    await sleep(450);
    A.accept = false; if (A.cur) aFinal(A.cur, 'speech'); else { clearTimeout(A.spT); A.spT = setTimeout(() => setSpeaking(false), 1200); } A.cur = '';
  }
}
let webRec = null;
/* --- transcription from the shared mic stream (Android 13+) --- */
let pcmReady = false;
async function pcmInit() {
  if (pcmReady) return; pcmReady = true;
  await PcmSpeech.addListener('partial', d => { if (A.pcmOn) onPartial(d.text || ''); });
  await PcmSpeech.addListener('segment', d => { if (A.pcmOn) { A.gotText = true; onSegmentEnd(d.text || ''); } });
  await PcmSpeech.addListener('final', d => { if (A.pcmOn) { A.gotText = true; onSegmentEnd(d.text || ''); } });
  await PcmSpeech.addListener('state', d => { log('תמלול: ' + d.state); if (d.state === 'speech' && A.want) setSpeaking(true); if (d.state === 'end' && A.pcmOn && A.want) restartPcm(); });
  await PcmSpeech.addListener('error', d => {
    log('שגיאת תמלול ' + d.code);
    if (!A.pcmOn) return;
    if (!A.gotText && Date.now() - A.pcmT0 < 4000 && ![6, 7].includes(d.code)) { log('מעבר לתמלול רגיל'); stopPcm(); startHalfDuplex(); return; }
    if (A.want) restartPcm();
  });
}
/* Send the running transcript in pieces: every 8 words, or after 2 seconds without new words */
const CHUNK_WORDS = 8, PAUSE_MS = 2000;
function words(t) { return String(t || '').trim().split(/\s+/).filter(Boolean); }
function onPartial(text) {
  const w = words(text);
  if (w.length < (A.committed || 0)) A.committed = 0;           // recognizer started a new phrase
  A.curWords = w; A.cur = w.slice(A.committed || 0).join(' ');
  A.gotText = A.gotText || w.length > 0;
  if (w.length - 1 - (A.committed || 0) >= CHUNK_WORDS) {      // keep the last word, it may still change
    aFinal(w.slice(A.committed, w.length - 1).join(' '), 'speech'); A.committed = w.length - 1;
    A.cur = w.slice(A.committed).join(' ');
  }
  aInterim(A.cur);
  clearTimeout(A.pauseT);
  A.pauseT = setTimeout(() => { const ww = A.curWords || []; if (ww.length > (A.committed || 0)) { aFinal(ww.slice(A.committed).join(' '), 'speech'); A.committed = ww.length; A.cur = ''; } }, PAUSE_MS);
}
function onSegmentEnd(text) {
  clearTimeout(A.pauseT);
  const w = words(text); const rest = w.slice(Math.min(A.committed || 0, w.length)).join(' ');
  if (rest) aFinal(rest, 'speech');
  A.committed = 0; A.curWords = []; A.cur = '';
}
function restartPcm() { clearTimeout(A.pcmRT); A.pcmRT = setTimeout(async () => { if (!A.want || !A.pcmOn) return; if (A.cur) { aFinal(A.cur, 'speech'); A.cur = ''; } A.committed = 0; A.curWords = []; try { await PcmSpeech.start({ language: me.lang, sampleRate: 16000 }); } catch (e) { log('שגיאת הפעלה: ' + (e.message || e)); } }, 300); }
async function startPcm() {
  const st = await getMic(); if (!st) throw new Error('no mic');
  await pcmInit();
  A.pcmOn = true; A.gotText = false; A.pcmT0 = Date.now(); A.cur = ''; A.committed = 0; A.curWords = [];
  await PcmSpeech.start({ language: me.lang, sampleRate: 16000 });
  const c = actx(); const src = c.createMediaStreamSource(st); const proc = c.createScriptProcessor(4096, 1, 1);
  const ratio = c.sampleRate / 16000; let pend = [], pendLen = 0;
  proc.onaudioprocess = e => {
    if (!A.pcmOn) return;
    const inp = e.inputBuffer.getChannelData(0), n = Math.floor(inp.length / ratio), out = new Int16Array(n);
    for (let k = 0; k < n; k++) { const a = Math.floor(k * ratio), b = Math.min(inp.length, Math.floor((k + 1) * ratio)); let sum = 0; for (let m = a; m < b; m++) sum += inp[m]; const v = Math.max(-1, Math.min(1, sum / Math.max(1, b - a))); out[k] = v < 0 ? v * 0x8000 : v * 0x7fff; }
    pend.push(out); pendLen += n;
    if (pendLen >= 3200) {
      const all = new Uint8Array(pendLen * 2); let off = 0; for (const p of pend) { all.set(new Uint8Array(p.buffer), off); off += p.length * 2; }
      pend = []; pendLen = 0; let bin = ''; for (let k = 0; k < all.length; k += 0x8000) bin += String.fromCharCode.apply(null, all.subarray(k, k + 0x8000));
      PcmSpeech.push({ data: btoa(bin) }).catch(() => {});
    }
  };
  const mute = c.createGain(); mute.gain.value = 0;
  src.connect(proc); proc.connect(mute); mute.connect(c.destination);
  A.pcmNodes = [src, proc, mute];
}
function stopPcm() {
  if (!A.pcmOn) return; A.pcmOn = false; clearTimeout(A.pcmRT);
  (A.pcmNodes || []).forEach(n => { try { n.disconnect(); } catch {} }); A.pcmNodes = null;
  PcmSpeech.stop().catch(() => {});
}
/* --- fallback for older Android: the recognizer takes the mic, the call pauses my voice meanwhile --- */
async function startHalfDuplex() {
  A.halfDuplex = true; releaseMic(); updVoice();
  try {
    const av = await SpeechRecognition.available(); if (!av.available) { aNote('זיהוי דיבור לא זמין בטלפון הזה. אפשר להקליד.'); A.want = false; updMic(); getMic(); return; }
    const p = await SpeechRecognition.requestPermissions(); if (p.speechRecognition !== 'granted') { aNote('צריך לאשר גישה למיקרופון כדי לתמלל.'); A.want = false; updMic(); getMic(); return; }
    await nativeInit();
  } catch (e) { aNote('לא ניתן להפעיל זיהוי דיבור: ' + (e.message || e)); A.want = false; updMic(); getMic(); return; }
  nativeLoop();
}
async function startRec() {
  aNote('');
  if (NATIVE) {
    A.want = true; updMic();
    let ok = false;
    try { const av = await PcmSpeech.available(); log('Android ' + av.sdk + (av.available ? ' · תמלול משותף לשיחה' : ' · תמלול רגיל')); ok = av.available; } catch { ok = false; }
    if (ok) { try { await startPcm(); return; } catch (e) { log('תמלול משותף נכשל: ' + (e.message || e)); stopPcm(); } }
    startHalfDuplex(); return;
  }
  if (!WEBSR) { aNote('הדפדפן לא תומך בזיהוי דיבור. אפשר להקליד.'); return; }
  A.want = true; updMic();
  const r = new WEBSR(); r.lang = me.lang; r.continuous = true; r.interimResults = true; webRec = r;
  r.onresult = e => { let interim = ''; for (let i = e.resultIndex; i < e.results.length; i++) { const res = e.results[i]; if (res.isFinal) aFinal(res[0].transcript, 'speech'); else interim += res[0].transcript; } aInterim(interim); };
  r.onerror = e => { if (e.error === 'not-allowed') { A.want = false; updMic(); aNote('צריך לאשר גישה למיקרופון.'); } };
  r.onend = () => { if (A.want && webRec === r) setTimeout(() => { try { r.start(); } catch {} }, 200); };
  try { r.start(); } catch {}
}
function stopRec() {
  const was = A.want; A.want = false; updMic(); if (!was) return;
  if (NATIVE) {
    if (A.pcmOn) { stopPcm(); setTimeout(() => { if (A.cur) { aFinal(A.cur, 'speech'); A.cur = ''; } }, 1500); }
    if (A.halfDuplex) {
      try { SpeechRecognition.stop(); } catch {}
      setTimeout(() => { if (A.cur) { aFinal(A.cur, 'speech'); A.cur = ''; } A.halfDuplex = false; if (A.state === 'in') getMic(); updVoice(); }, 600);
    }
  }
  else { const r = webRec; webRec = null; if (r) try { r.stop(); } catch {} if (A.interim) aFinal(A.interim, 'speech'); }
}
function addBText(text) {
  if (!text) return;
  $('aFromB').insertAdjacentHTML('beforeend', `<p>${esc(timeStr(Date.now()))} · ${esc(text)}</p>`); $('aFromB').scrollTop = 1e6;
  speak(text);
}
function initA() {
  renderContacts(); renderA(); aSetState('idle');
  $('aContacts').onclick = e => {
    const b = e.target.closest('button'); if (!b) return; const i = +b.dataset.i;
    if (b.classList.contains('del')) { contacts.splice(i, 1); store.set('acc-contacts', contacts); renderContacts(); } else aCall(contacts[i]);
  };
  $('aAdd').onsubmit = e => {
    e.preventDefault(); const code = $('aAddCode').value.replace(/\D/g, ''), name = $('aAddName').value.trim() || 'צד ב\'';
    if (code.length !== 6) { aNote('הקוד צריך להיות 6 ספרות.'); return; }
    contacts.push({ name, code }); store.set('acc-contacts', contacts); $('aAddCode').value = ''; $('aAddName').value = ''; aNote(''); renderContacts();
  };
  $('aHang').onclick = () => { aSend({ type: 'hangup' }); aEnd(); };
  $('aMic').onclick = () => A.want ? stopRec() : startRec();
  $('aSpk').onclick = () => { A.speaker = A.speaker === false; store.set('acc-aspk', { on: A.speaker }); updSpk(); routeAudio(A.speaker); };
  $('aVoice').onclick = () => {
    A.voice = !A.voice; store.set('acc-avoice', { on: A.voice });
    if (A.sendTrack) A.sendTrack.enabled = A.voice;
    updVoice();
  };
  $('aForm').onsubmit = e => { e.preventDefault(); const t = $('aText').value.trim(); if (!t) return; $('aText').value = ''; aFinal(t, 'typed'); };
  $('aChips').innerHTML = ['שלום, מה שלומך?', 'רגע, אני חושב', 'אפשר לחזור על זה?', 'הבנתי', 'אני מגיע עוד 10 דקות', 'להתראות'].map(p => `<button type="button">${esc(p)}</button>`).join('');
  $('aChips').onclick = e => { const b = e.target.closest('button'); if (b) aFinal(b.textContent, 'quick'); };
  $('aSettings').onclick = () => { $('aName').value = me.name; $('aLang').value = me.lang; $('aCode').textContent = me.code; $('dlgA').showModal(); };
  $('aClose').onclick = () => { me.name = $('aName').value.trim() || 'צד א\''; me.lang = $('aLang').value; store.set('acc-me', me); $('dlgA').close(); };
  $('aFlags').onclick = () => { $('dlgA').close(); $('dlgFlags').showModal(); };
  $('aSwitch').onclick = () => switchRole();
}

/* ================= SIDE B ================= */
const B = { state: 'idle', conn: null, call: null, items: [], interim: '', stream: null, micOn: true, wordQ: [], word: '' };
function bNote(t) { $('bNote').textContent = t || ''; }
function bSend(m) { if (B.conn && B.conn.open) try { B.conn.send(m); } catch {} }
function bSetState(s) {
  B.state = s; document.body.classList.toggle('incall', s === 'in');
  if (s === 'idle') setConnStatus(); else $('bStatus').textContent = s === 'in' ? 'בשיחה' : 'שיחה נכנסת';
}
function bIncoming(conn) {
  log('חיבור נכנס מ-' + conn.peer);
  conn.on('iceStateChanged', st => log('ICE: ' + st));
  watchIce(conn);
  conn.on('open', () => log('ערוץ פתוח'));
  conn.on('error', err => log('שגיאת חיבור: ' + (err.type || '') + ' ' + (err.message || err)));
  if (B.state !== 'idle') { conn.on('open', () => { try { conn.send({ type: 'busy' }); } catch {} setTimeout(() => conn.close(), 500); }); return; }
  B.conn = conn;
  conn.on('data', m => { if (B.conn === conn) bData(m); });
  conn.on('close', () => { if (B.conn === conn) bEnd('השיחה הסתיימה.'); });
}
function bData(m) {
  if (m.type !== 'interim') log('התקבל: ' + m.type);
  switch (m.type) {
    case 'ring': if (B.state === 'idle') { bNote(''); bSetState('ringing'); ring(true, String(m.name || 'צד א\'')); } break;
    case 'hangup': bEnd('צד א\' ניתק.'); break;
    case 'final':
      if (B.state !== 'in' || !m.item) break;
      B.items.push({ text: String(m.item.text || ''), t: Date.now() }); B.interim = ''; announce(String(m.item.text || ''));
      if (bset.mode === 'word') { B.wordQ.push(...String(m.item.text).split(/\s+/).filter(Boolean)); pumpWords(); }
      renderB(); break;
    case 'interim': if (B.state === 'in') { B.interim = String(m.text || ''); if (!flags.stable && bset.mode !== 'word') renderB(); } break;
    case 'speaking': if (B.state === 'in') cue(!!m.on); break;
  }
}
function ring(on, name) {
  const r = $('bRing'); clearInterval(B.ringT); r.classList.remove('blink'); r.classList.toggle('show', on);
  if (!on) return;
  $('bRingT').textContent = 'שיחה נכנסת מ' + name;
  setTimeout(() => $('bAnswer').focus(), 50);
  if (!flags.ring) { vib(300); return; }
  const beat = () => {
    r.classList.toggle('blink');
    if (r.classList.contains('blink')) {
      vib(400);
      const c = actx(); if (c && c.state === 'running') { const o = c.createOscillator(), g = c.createGain(); o.frequency.value = 880; g.gain.value = .3; o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + .35); }
    }
  };
  beat(); B.ringT = setInterval(beat, 700);
}
async function bAnswer() {
  ring(false); B.items = []; B.interim = ''; B.word = ''; B.wordQ = []; bSetState('in'); renderB();
  bSend({ type: 'answer' }); bSend({ type: 'bset', s: bset });
  try { B.stream = await navigator.mediaDevices.getUserMedia({ audio: { noiseSuppression: true, echoCancellation: true, autoGainControl: true } }); }
  catch { B.stream = null; bNote('אין גישה למיקרופון. אפשר להקליד להקראה.'); }
  if (B.state !== 'in') { stopStream(); return; }
  setMic(true);
  if (!B.stream) { const c = actx(); if (c && B.conn && peer) { const sil = c.createMediaStreamDestination().stream; B.call = peer.call(B.conn.peer, sil); B.call.on('stream', st => { const au = $('bAudio'); au.srcObject = st; au.play().catch(() => {}); }); } return; }
  B.stopMeter = meter(B.stream, $('bMic'));
  B.call = peer.call(B.conn.peer, B.stream);
  B.call.on('stream', st => { log('מתקבל הקול של צד א\''); const au = $('bAudio'); au.srcObject = st; au.volume = 1; au.play().catch(() => {}); routeAudio(true); setTimeout(() => routeAudio(true), 1500); });
}
function stopStream() { if (B.stopMeter) { B.stopMeter(); B.stopMeter = null; } if (B.stream) B.stream.getTracks().forEach(t => t.stop()); B.stream = null; }
function bEnd(note) {
  ring(false); clearTimeout(B.wordT); B.wordT = null;
  if (B.call) { try { B.call.close(); } catch {} B.call = null; }
  if (B.conn) { const c = B.conn; B.conn = null; try { c.close(); } catch {} }
  stopStream(); resetAudio(); clearInterval(B.cueT); $('bSpeaking').classList.remove('on'); $('screenB').classList.remove('talking'); bSetState('idle'); renderB(); bNote(note);
}
function setMic(on) {
  B.micOn = on && !!B.stream; if (B.stream) B.stream.getAudioTracks().forEach(t => t.enabled = B.micOn);
  $('bMic').setAttribute('aria-pressed', B.micOn);
  $('bMicTxt').textContent = !B.stream ? 'אין מיקרופון' : B.micOn ? 'המיקרופון פתוח · צד א\' שומע אותך' : 'המיקרופון סגור · לחצו כדי לדבר';
}
function renderB() {
  const d = $('bDisplay'); d.classList.toggle('word', bset.mode === 'word');
  d.innerHTML = displayHTML(B.items, B.interim, bset, B.word);
  if (bset.mode !== 'word') d.scrollTop = d.scrollHeight;
}
function pumpWords() {
  if (B.wordT) return;
  const step = () => { if (!B.wordQ.length) { B.wordT = null; return; } B.word = B.wordQ.shift(); renderB(); B.wordT = setTimeout(step, bset.speed); };
  step();
}
function announce(t) { const r = $('bSR'); r.textContent = ''; setTimeout(() => r.textContent = t, 50); }
function cue(on) {
  $('bSpeaking').classList.toggle('on', on); $('screenB').classList.toggle('talking', on);
  clearInterval(B.cueT);
  if (on && flags.cues) B.cueT = setInterval(() => vib(80), 2500);
  if (!flags.cues) return;
  vib(on ? 150 : [60, 80, 60]);
  const sb = $('screenB'); sb.classList.add('flash'); clearTimeout(B.flT); B.flT = setTimeout(() => sb.classList.remove('flash'), on ? 500 : 300);
}
function applyB() {
  const s = bset; $('screenB').dataset.contrast = s.contrast;
  $('bDisplay').style.setProperty('--bsize', s.size); $('bSize').value = s.size; $('bSizeV').textContent = s.size;
  $('bMode').value = s.mode; $('bSpeed').value = s.speed; $('bSpeedV').textContent = (s.speed / 1000).toFixed(2) + ' שניות';
  $('bSpeedL').style.display = s.mode === 'word' ? '' : 'none';
  document.querySelectorAll('#bThemes button').forEach(b => b.setAttribute('aria-pressed', b.dataset.c === s.contrast));
  store.set('acc-b', s); renderB();
}
function setB(p) { bset = { ...bset, ...p }; applyB(); bSend({ type: 'bset', s: bset }); }
function initB() {
  $('bCode').textContent = me.code.replace(/(\d{3})(\d{3})/, '$1 $2');
  applyB(); bSetState('idle'); awake(true);
  $('bAnswer').onclick = () => { actx(); bAnswer(); };
  $('bDecline').onclick = () => { ring(false); bSend({ type: 'decline' }); const c = B.conn; B.conn = null; setTimeout(() => { try { c && c.close(); } catch {} }, 500); bSetState('idle'); };
  $('bHang').onclick = () => { bSend({ type: 'hangup' }); bEnd(''); };
  $('bMic').onclick = () => { setMic(!B.micOn); vib(B.micOn ? 80 : [40, 40, 40]); };
  $('bForm').onsubmit = e => { e.preventDefault(); const t = $('bText').value.trim(); if (!t || B.state !== 'in') return; $('bText').value = ''; bSend({ type: 'btext', text: t }); bNote('נשלח להקראה: ' + t); };
  $('bSize').oninput = e => setB({ size: +e.target.value });
  $('bSpeed').oninput = e => setB({ speed: +e.target.value });
  $('bMode').onchange = e => { B.wordQ = []; setB({ mode: e.target.value }); };
  $('bThemes').onclick = e => { const b = e.target.closest('button'); if (b) setB({ contrast: b.dataset.c }); };
  $('bCopy').onclick = async () => { try { await navigator.clipboard.writeText(B.items.map(i => `[${timeStr(i.t)}] ${i.text}`).join('\n')); bNote('התמליל הועתק.'); } catch { bNote('ההעתקה לא הצליחה.'); } };
  $('bFlags').onclick = () => $('dlgFlags').showModal();
  $('bSwitch').onclick = () => switchRole();
}

/* ---------- flags, role, start ---------- */
function applyFlags() {
  store.set('acc-flags', flags);
  document.body.classList.toggle('no-btts', !flags.btts); document.body.classList.toggle('no-meter', !flags.meter);
  $('flagList').innerHTML = FLAGS.map(([k, t, d]) => `<label class="flag"><input type="checkbox" data-k="${k}"${flags[k] ? ' checked' : ''}><span><b>${esc(t)}</b><br><span class="small">${esc(d)}</span></span></label>`).join('');
}
$('flagList').onchange = e => { const k = e.target.dataset.k; if (k) { flags[k] = e.target.checked; applyFlags(); if (me.role === 'b') renderB(); else renderA(); } };
$('flagsClose').onclick = () => $('dlgFlags').close();
function switchRole() {
  if (A.state !== 'idle') { aSend({ type: 'hangup' }); aEnd(); }
  if (B.state !== 'idle') { bSend({ type: 'hangup' }); bEnd(''); }
  try { $('dlgA').close(); } catch {}
  me.role = 'none'; store.set('acc-me', me); document.body.dataset.role = 'none';
}
/* Android WebView hides local network addresses until the page has used the microphone.
   Asking once at start lets two phones on the same Wi-Fi find each other directly. */
async function warmMic() {
  try { const st = await navigator.mediaDevices.getUserMedia({ audio: true }); st.getTracks().forEach(t => t.stop()); log('הרשאת מיקרופון: ניתנה'); }
  catch (e) { log('הרשאת מיקרופון: ' + (e.name || e)); }
}
async function start(role) {
  me.role = role; store.set('acc-me', me); document.body.dataset.role = role;
  if (role === 'a') initA(); else initB();
  await warmMic();
  if (!peer) connectPeer(); else setConnStatus();
}
$('pickA').onclick = () => start('a');
$('pickB').onclick = () => start('b');
applyFlags();
if (me.role === 'a' || me.role === 'b') start(me.role);
