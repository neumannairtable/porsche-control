// RC Garage: ovládání LEGO Technic 42176 (Technic Move Hub 88019) přes Web Bluetooth.
// Řídí přes jízdní program v autě (port 0x36). Ten po kalibraci drží úhel kol,
// takže natočení 0 = kola rovně. Přímý výkon do motoru řízení (port 0x34) tohle neumí.
// Protokol a pořadí kroků: github.com/maxswinkels/42176-controller (MIT).

const SERVICE = '00001623-1212-efde-1623-785feabcd123';
const CHARACTERISTIC = '00001624-1212-efde-1623-785feabcd123';

const DRIVE_PORT = 0x36;
const STEER_LIMIT = 70;            // mechanický doraz řízení, víc už jen vrže
const TICK_MS = 50;                // 20 příkazů za sekundu
const HUB_COOLDOWN_MS = 3000;      // po odpojení auto chvíli uklízí starou relaci
const FLAG = {brake:0x01, lightsOff:0x04, calibrateEnd:0x08, calibrateStart:0x10};

const bytes = (...values) => new Uint8Array(values);
const FRAME = {
  // Pozor: na 0x34 se nesmí přihlásit odběr polohy, jízdní program by přišel o řízení.
  drive:(speed, steer, flags) => bytes(0x0d,0,0x81,DRIVE_PORT,0x11,0x51,0,0x03,0, speed & 0xff, steer & 0xff, flags, 0),
  battery:bytes(0x05,0,0x01,0x06,0x05),
  batteryUpdates:bytes(0x05,0,0x01,0x06,0x02),
  endSession:bytes(0x04,0,0x02,0x02),
  vmSubscribe:bytes(0x0a,0,0x41,DRIVE_PORT,0,1,0,0,0,1),
  vmState:bytes(0x05,0,0x21,DRIVE_PORT,0),
  vmStop:bytes(0x0a,0,0x81,DRIVE_PORT,0x11,0x51,0,0,0,0),
  vmStart:bytes(0x08,0,0x81,DRIVE_PORT,0x11,0x51,0,0x01),
  vmArm:bytes(0x09,0,0x81,DRIVE_PORT,0x11,0x51,0,0x04,0x01)
};
const VM_STATES = {'1,0':'běží', '2,0':'zastavuje', '0,1':'stojí', '3,1':'pracuje'};
const vmRunning = () => hub.vm === 'běží' || hub.vm === 'pracuje';

const $ = id => document.getElementById(id);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = data => Array.from(data, b => b.toString(16).padStart(2, '0')).join(' ');

async function until(test, ms){
  const end = performance.now() + ms;
  while(!test()){
    if(performance.now() > end) return false;
    await sleep(20);
  }
  return true;
}
function withTimeout(promise, ms, message){
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Nastavení
const STORE = 'rc-garage.v1';
const S = {maxPower:50, steerLock:100, expo:30, trim:0, invertSteer:false, invertDrive:false, hexLog:false, withResponse:true};
try{ Object.assign(S, JSON.parse(localStorage.getItem(STORE)) || {}); }catch(err){ /* soukromý režim */ }
function save(){
  try{ localStorage.setItem(STORE, JSON.stringify(S)); }catch(err){ /* soukromý režim */ }
}

// Záznam
const lines = [];
function log(text){
  lines.push(new Date().toTimeString().slice(0, 8) + '  ' + text);
  if(lines.length > 500) lines.shift();
  $('log').textContent = lines.join('\n');
  $('log').scrollTop = $('log').scrollHeight;
}

// Spojení s autem. phase: idle | opening | ready
const hub = {device:null, char:null, phase:'idle', session:0, heard:0, drivePort:false, vm:'', rejected:false, battery:null, wide:false, endedAt:0};

// Najednou smí běžet jen jeden zápis, další čeká ve frontě.
let writeChain = Promise.resolve();
function write(data, {timeout = 3000, confirm = S.withResponse} = {}){
  const job = writeChain.then(() => {
    const c = hub.char;
    if(!c) throw new Error('auto není připojené');
    if(S.hexLog) log('→ ' + hex(data));
    const plain = !confirm && c.properties.writeWithoutResponse && c.writeValueWithoutResponse;
    const sent = plain ? c.writeValueWithoutResponse(data) : c.writeValue ? c.writeValue(data) : c.writeValueWithResponse(data);
    return withTimeout(sent, timeout, 'auto nepotvrdilo příkaz');
  });
  writeChain = job.catch(() => {});
  return job;
}

function onMessage(event){
  const view = event.target.value;
  const data = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  hub.heard++;
  if(S.hexLog) log('← ' + hex(data));
  if(data[2] === 0x01 && data[3] === 0x06 && data[4] === 0x06){
    hub.battery = data[5];
    render();
  }else if(data[2] === 0x04 && data[3] === DRIVE_PORT){
    hub.drivePort = data[4] === 0x01;
  }else if(data[2] === 0x45 && data[3] === DRIVE_PORT){
    hub.vm = VM_STATES[data[4] + ',' + data[5]] || '';
  }else if(data[2] === 0x05){
    log('Auto odmítlo příkaz 0x' + data[3].toString(16) + ', kód ' + data[4]);
    if(data[3] === 0x81 && data[4] === 0x05) hub.rejected = true;
  }
}

async function pickCar(){
  if(!navigator.bluetooth){
    setState('Tady Bluetooth nejde', 'Na iPhonu otevři tuhle stránku v aplikaci Bluefy, na počítači v Chromu.', true);
    return;
  }
  const options = hub.wide
    ? {acceptAllDevices:true, optionalServices:[SERVICE]}
    : {filters:[{services:[SERVICE]}, {namePrefix:'Technic'}], optionalServices:[SERVICE]};
  let device;
  try{
    device = await navigator.bluetooth.requestDevice(options);
  }catch(err){
    hub.wide = !hub.wide;
    log('Výběr auta: ' + err.message);
    setState('Auto nebylo vybrané', 'Zkontroluj, že auto bliká a aplikace LEGO je zavřená. Pak klepni znovu a vyber Technic Move.', true);
    return;
  }
  if(device !== hub.device) device.addEventListener('gattserverdisconnected', () => { if(device === hub.device) onLost('auto ukončilo spojení'); });
  hub.device = device;
  await open(2);
}

// Připojí auto; při neúspěchu to zkusí nejvýš tolikrát, kolik dovolí tries.
async function open(tries){
  const session = ++hub.session;
  hub.phase = 'opening';
  let healed = false;
  for(let attempt = 1; attempt <= tries; attempt++){
    try{
      await handshake(session);
      if(hub.rejected && !healed){
        // Minulá relace neskončila čistě. Spraví to řádné ukončení a nové připojení.
        healed = true;
        log('Auto drží starou relaci, připojuji znovu.');
        await endSession();
        alive(session, false);
        await handshake(session);
      }
      if(hub.rejected) throw new Error('auto odmítá příkazy');
      hub.phase = 'ready';
      car.lights = false;
      car.failures = 0;
      lock('Pusť páčky');
      keepAwake();
      log('Auto připojené, kola srovnaná.');
      render();
      return;
    }catch(err){
      if(session !== hub.session){
        // Zrušeno uprostřed: spojení, které se stihlo otevřít, hned zavřít.
        if(hub.phase === 'idle') try{ hub.device.gatt.disconnect(); }catch(e){ /* už odpojeno */ }
        return;
      }
      log('Připojení se nepovedlo: ' + err.message);
      await endSession();
      if(session !== hub.session) return;
    }
  }
  hub.phase = 'idle';
  render();
  setState('Auto se nepřipojilo', 'Zmáčkni na autě zelené tlačítko, ať zhasne. Pak ho znovu zapni a klepni na Připojit auto.', true);
}

function alive(session, needLink = true){
  if(session !== hub.session) throw new Error('zrušeno');
  if(needLink && hub.device.gatt.connected === false) throw new Error('spojení spadlo');
}

async function handshake(session){
  setState('Připojuji auto', 'Když se telefon zeptá na spárování, potvrď ho.');
  render();
  await sleep(Math.max(0, hub.endedAt + HUB_COOLDOWN_MS - Date.now()));
  alive(session, false);
  Object.assign(hub, {heard:0, drivePort:false, vm:'', rejected:false});

  const server = await withTimeout(hub.device.gatt.connect(), 20000, 'auto neodpovídá');
  alive(session);
  const service = await server.getPrimaryService(SERVICE);
  const characteristic = await service.getCharacteristic(CHARACTERISTIC);
  alive(session);
  characteristic.removeEventListener('characteristicvaluechanged', onMessage);
  characteristic.addEventListener('characteristicvaluechanged', onMessage);
  hub.char = characteristic;
  await characteristic.startNotifications();
  alive(session);

  // První zápis vyvolá spárování, proto má dlouhý limit.
  await write(FRAME.battery, {timeout:40000, confirm:true});
  if(!await until(() => hub.heard, 4000)) throw new Error('auto je připojené, ale neodpovídá');
  await write(FRAME.batteryUpdates);
  // Dokud auto neohlásí jízdní port, příkazy potvrdí a zahodí.
  if(await until(() => hub.drivePort, 3000)) await sleep(400);
  else log('Auto neohlásilo jízdní port, pokračuji.');
  alive(session);
  await calibrate(session);
}

async function calibrate(session){
  setState('Srovnávám kola', 'Kola se samy otočí na obě strany. Nedrž je.');
  hub.vm = '';
  await write(FRAME.vmSubscribe);
  await write(FRAME.vmState);
  await until(() => hub.vm, 1000);
  log('Jízdní program: ' + (hub.vm || 'neznámý stav'));
  if(hub.vm && !vmRunning()){
    await write(FRAME.vmStop);
    await until(() => hub.vm === 'stojí', 2000);
    await write(FRAME.vmStart);
    await until(vmRunning, 2000);
    log('Jízdní program po startu: ' + hub.vm);
  }
  await write(FRAME.vmArm);
  await sleep(300);
  alive(session);
  hub.rejected = false;
  // Každý kalibrační příkaz jen jednou a pak čekat, opakování shodí spojení.
  await write(FRAME.drive(0, 0, FLAG.calibrateStart));
  await sleep(1500);
  alive(session);
  await write(FRAME.drive(0, 0, FLAG.calibrateEnd));
  await sleep(2500);
  alive(session);
}

async function recalibrate(){
  if(hub.phase !== 'ready') return;
  const session = hub.session;
  hub.phase = 'opening';
  setState('Srovnávám kola');
  render();
  try{
    await write(brakeFrame());
    await sleep(400);
    await calibrate(session);
    if(hub.rejected) throw new Error('auto odmítá příkazy');
    hub.phase = 'ready';
    lock('Pusť páčky');
    render();
  }catch(err){
    if(session !== hub.session) return;
    log('Srovnání kol se nepovedlo: ' + err.message);
    await endSession();
    if(session === hub.session) open(2);
  }
}

// Relaci musí ukončit samo auto. Jinak příště příkazy odmítá, a to i po vypnutí.
async function endSession(){
  const {char, device} = hub;
  if(char && device.gatt.connected !== false){
    const goodbye = async () => {
      await write(FRAME.drive(0, 0, FLAG.lightsOff), {timeout:1000});
      await write(FRAME.endSession, {timeout:1000});
      await sleep(300);
    };
    try{ await withTimeout(goodbye(), 2500, 'fronta stojí'); }catch(err){ /* spojení už nemusí existovat */ }
  }
  if(hub.char === char) hub.char = null;
  try{ device.gatt.disconnect(); }catch(err){ /* už odpojeno */ }
  hub.endedAt = Date.now();
}

async function disconnect(){
  hub.session++;
  hub.phase = 'closing';
  render();
  await endSession();
  hub.phase = 'idle';
  hub.battery = null;
  log('Odpojeno.');
  render();
  showIdle();
}

function onLost(reason){
  if(hub.phase !== 'ready') return;      // při připojování a odpojování to řeší volající
  log('Spojení spadlo: ' + reason);
  hub.phase = 'opening';
  hub.char = null;
  hub.endedAt = Date.now();
  try{ hub.device.gatt.disconnect(); }catch(err){ /* už odpojeno */ }
  open(3);
}

// Jízda
const car = {speed:0, steer:0, braking:false, lights:false, locked:true, lockText:'', brakeUntil:0, failures:0};
const lightFlag = () => car.lights ? 0 : FLAG.lightsOff;
const brakeFrame = () => FRAME.drive(0, car.steer, lightFlag() | FLAG.brake);

// Auto stojí, dokud nejsou všechny páčky v klidu.
function lock(text){
  car.locked = true;
  car.lockText = text;
  car.speed = 0;
}
function stop(text){
  if(hub.phase !== 'ready') return;
  lock(text);
  car.brakeUntil = performance.now() + 600;
  nextFrame = null;                      // čekající jízdní příkaz už nesmí odejít za brzdou
  log('Zastaveno: ' + text);
  // Rovnou, bez čekání na další krok: na skryté stránce se časovače zpomalí.
  write(brakeFrame()).catch(() => {});
}

let nextFrame = null, pumping = false;
async function pump(){
  if(pumping) return;
  pumping = true;
  while(nextFrame && hub.phase === 'ready'){
    const started = performance.now(), frame = nextFrame;
    nextFrame = null;
    try{
      await write(frame);
      car.failures = 0;
    }catch(err){
      if(++car.failures === 1) log('Příkaz neprošel: ' + err.message);
      if(car.failures >= 5) onLost('příkazy neprocházejí');
    }
    await sleep(Math.max(0, started + TICK_MS - performance.now()));
  }
  pumping = false;
}

function drive(input, now, dt){
  const atRest = Math.abs(input.throttle) < 0.05 && Math.abs(input.steer) < 0.1 && !input.brake;
  if(car.locked && atRest && now > car.brakeUntil) car.locked = false;

  const target = car.locked ? 0 : input.throttle * S.maxPower;
  if(target * car.speed < 0) car.speed = 0;                                   // změna směru přes nulu
  else if(Math.abs(target) <= Math.abs(car.speed)) car.speed = target;         // ubrat hned
  else car.speed += clamp(target - car.speed, -0.3 * dt, 0.3 * dt);            // přidat plynule, šetří převody

  const side = S.invertSteer ? -1 : 1;
  const wanted = (car.locked ? 0 : input.steer * STEER_LIMIT * S.steerLock / 100) + S.trim;
  car.steer = Math.round(clamp(wanted, -STEER_LIMIT, STEER_LIMIT)) * side;

  car.braking = now < car.brakeUntil || input.brake;
  if(car.braking) car.speed = 0;
  nextFrame = car.braking ? brakeFrame() : FRAME.drive(Math.round(car.speed) * (S.invertDrive ? -1 : 1), car.steer, lightFlag());
  pump();
}

// Ovladač a klávesnice
const keys = new Set();
function currentPad(){
  const pads = Array.from(navigator.getGamepads ? navigator.getGamepads() : []).filter(p => p && p.connected);
  return pads.find(p => p.mapping === 'standard') || pads.find(p => p.axes.length >= 2 && p.buttons.length >= 8) || null;
}
const level = (pad, index) => {
  const button = pad && pad.buttons[index];
  return button == null ? 0 : typeof button === 'object' ? button.value : button;
};
function shape(value){
  const dead = 0.08, size = Math.abs(value);
  if(size < dead) return 0;
  const x = Math.min(1, (size - dead) / (1 - dead)), curve = S.expo / 100;
  return Math.sign(value) * ((1 - curve) * x + curve * x ** 3);
}
function readInput(pad){
  const key = code => keys.has(code) ? 1 : 0;
  return {
    throttle:clamp(level(pad, 7) - level(pad, 6) + key('KeyW') - key('KeyS'), -1, 1),
    steer:clamp(shape(pad ? pad.axes[0] || 0 : 0) + key('KeyD') - key('KeyA'), -1, 1),
    brake:level(pad, 2) > 0.5 || keys.has('KeyB')
  };
}
const PAD_ACTIONS = {
  1:() => toggleLights(), 9:() => stop('Stop z ovladače'),
  12:() => change('maxPower', 10), 13:() => change('maxPower', -10),
  14:() => change('trim', -1), 15:() => change('trim', 1)
};
const held = {};
function padActions(pad){
  for(const index in PAD_ACTIONS){
    const down = level(pad, index) > 0.5;
    if(down && !held[index]) PAD_ACTIONS[index]();
    held[index] = down;
  }
}
function toggleLights(){
  if(hub.phase !== 'ready') return;
  car.lights = !car.lights;
  render();
}

// Hlavní smyčka
let lastLoop = performance.now(), hadPad = false, stalled = false;
function loop(now){
  requestAnimationFrame(loop);
  const dt = Math.min(100, now - lastLoop);
  lastLoop = now;
  stalled = false;
  const pad = currentPad();
  if(hadPad && !pad) stop('Ovladač se odpojil');
  if(hadPad !== !!pad){ hadPad = !!pad; render(); }
  padActions(pad);
  const input = readInput(pad);
  if(hub.phase === 'ready'){
    drive(input, now, dt);
    showDriving(pad);
  }
  showCar(hub.phase === 'ready' ? car.steer * (S.invertSteer ? -1 : 1) : input.steer * STEER_LIMIT * S.steerLock / 100);
}
// Pojistka: zasekne-li se stránka, auto zastaví.
setInterval(() => {
  if(!stalled && hub.phase === 'ready' && performance.now() - lastLoop > 500){
    stalled = true;
    stop('Stránka se zasekla');
  }
}, 200);

// Obrazovka
function text(el, value){ if(el.textContent !== value) el.textContent = value; }
function setState(title, hint, bad){
  text($('stateText'), title);
  text($('stateHint'), hint || '');
  $('stateText').parentElement.classList.toggle('bad', !!bad);
}
function showDriving(pad){
  if(car.locked) setState(car.lockText, 'Pojede to, až budou páčky a plyn v klidu.');
  else if(car.braking) setState('Brzda');
  else if(Math.abs(car.speed) >= 1) setState(car.speed > 0 ? 'Jedeš' : 'Couváš');
  else setState('Můžeš jet', pad ? '' : 'Zmáčkni cokoli na ovladači PS5, ať se přihlásí.');
}
function showCar(steer){
  const turn = 'rotate(' + (steer / STEER_LIMIT * 28).toFixed(1) + 'deg)';
  for(const id of ['wheelL', 'wheelR']) if($(id).style.transform !== turn) $(id).style.transform = turn;
  const ready = hub.phase === 'ready';
  text($('power'), String(ready ? Math.abs(Math.round(car.speed)) : 0));
  $('car').classList.toggle('lit', ready && car.lights);
  $('car').classList.toggle('braking', ready && car.braking);
}
function render(){
  const ready = hub.phase === 'ready', low = ready && hub.battery !== null && hub.battery <= 20;
  $('linkCar').className = ready ? 'on' : '';
  $('linkPad').className = hadPad ? 'on' : '';
  $('linkBattery').className = low ? 'low' : ready && hub.battery !== null ? 'on' : '';
  text($('linkBattery'), ready && hub.battery !== null ? 'Baterie ' + hub.battery + ' %' : 'Baterie');
  text($('btnConnect'), {idle:'Připojit auto', opening:'Zrušit', ready:'Odpojit auto', closing:'Odpojuji'}[hub.phase]);
  $('btnConnect').disabled = hub.phase === 'closing';
  $('btnLights').disabled = $('btnCalibrate').disabled = !ready;
  text($('btnLights'), ready && car.lights ? 'Zhasnout' : 'Rozsvítit');
}
function showIdle(){
  setState('Auto není připojené', 'Zmáčkni zelené tlačítko na autě, ať bliká. Pak klepni na Připojit auto.');
}

const SLIDERS = ['maxPower', 'steerLock', 'expo'];
function showSettings(){
  for(const id of SLIDERS){
    $(id).value = S[id];
    text($('out' + id[0].toUpperCase() + id.slice(1)), S[id] + ' %');
  }
  text($('outTrim'), S.trim > 0 ? '+' + S.trim : String(S.trim));
}
function change(key, step){
  S[key] = key === 'trim' ? clamp(S.trim + step, -20, 20) : clamp(S[key] + step, 20, 100);
  save();
  showSettings();
}
for(const id of SLIDERS) $(id).addEventListener('input', () => { S[id] = Number($(id).value); save(); showSettings(); });
for(const id of ['invertSteer', 'invertDrive', 'hexLog', 'withResponse']){
  $(id).checked = S[id];
  $(id).addEventListener('change', () => { S[id] = $(id).checked; save(); });
}
$('trimLeft').addEventListener('click', () => change('trim', -1));
$('trimRight').addEventListener('click', () => change('trim', 1));
$('btnConnect').addEventListener('click', () => hub.phase === 'idle' ? pickCar() : disconnect());
$('btnLights').addEventListener('click', toggleLights);
$('btnCalibrate').addEventListener('click', recalibrate);
$('btnStop').addEventListener('click', () => hub.phase === 'opening' ? disconnect() : stop('Stop'));
$('btnCopy').addEventListener('click', async () => {
  try{ await navigator.clipboard.writeText(lines.join('\n')); text($('btnCopy'), 'Zkopírováno'); }
  catch(err){ text($('btnCopy'), 'Nejde zkopírovat, pošli fotku'); }
  setTimeout(() => text($('btnCopy'), 'Zkopírovat záznam'), 2500);
});

// Displej nesmí zhasnout, jinak se spojení přeruší.
async function keepAwake(){
  try{ if(navigator.wakeLock) await navigator.wakeLock.request('screen'); }
  catch(err){ log('Displej může zhasnout: ' + err.message); }
}

addEventListener('keydown', event => {
  if(hub.phase !== 'ready' || event.metaKey || event.ctrlKey || event.altKey) return;
  if(event.code === 'Space'){ event.preventDefault(); stop('Stop'); return; }
  if(event.code === 'KeyL' && !event.repeat) toggleLights();
  keys.add(event.code);
});
addEventListener('keyup', event => keys.delete(event.code));
addEventListener('blur', () => { keys.clear(); stop('Okno není aktivní'); });
document.addEventListener('visibilitychange', () => {
  if(document.hidden){ keys.clear(); stop('Stránka byla na pozadí'); }
  else if(hub.phase === 'ready') keepAwake();
});
addEventListener('pagehide', () => {
  if(hub.phase !== 'ready' && hub.phase !== 'opening') return;
  write(FRAME.endSession).catch(() => {});   // na víc už při zavírání není čas
  disconnect();
});

showSettings();
render();
if(!navigator.bluetooth) setState('Tady Bluetooth nejde', 'Na iPhonu otevři tuhle stránku v aplikaci Bluefy, na počítači v Chromu.', true);
requestAnimationFrame(loop);
