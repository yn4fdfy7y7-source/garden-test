import { createPlanPicker } from './abk-locate.js?v=wall1';
import { createPhotoReader } from './abk-photo-reader.js?v=office2';
import { readPlanOrientationSample, rearCameraOrientation, calibratePlanYaw, projectPlanPoint } from './abk-direction.js?v=aim2';

const el = id => document.getElementById(id);
const setup = el('abkSetupPanel');
const live = el('abkLivePanel');
const start = el('abkStartCamera');
const planIntro = el('abkFieldIntro').textContent;
const fix = el('abkSetBearing');
const labels = el('abkFieldLabels');
const card = el('abkPlantCard');
let method = 'plan';
let level = '1';
let focusedRoom = '', floorCatalogue = new Map();
const photoAreas = {
  '1':{id:'r6',name:'Холл у архива',hint:'«Вяз» — на стене за зелёными стульями. «Ольха» — на боковой стенке у мойки возле санузла. Держите телефон так, чтобы в кадр попал угол стены.'},
  '2':{id:'r11',name:'Кабинет № 5',hint:'«Осина» — на стене за рабочими столами. «Пихта» — на стене над мойкой справа от проёма. Захватите в кадр проём и часть стены.'}
};
let picker, session, tagData;
let lastCameraMessage = '';
const wifiEnabled = document.querySelector('meta[name="abk-wifi-zone"]')?.content === '/api/wifi-zone';
let timer = 0;
const fieldHash = /^#abk-camera(?:-([12])(?:-(r\d+))?)?$/;
const SOURCE_GRACE_MS = 1800;
const SENSOR_IDLE_MS = 8000;

function say(node, message) {
  if (node.textContent !== message) node.textContent = message;
}
function cameraAvailable() {
  return window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}
function updateSetup() {
  start.disabled = !!session || !cameraAvailable();
  if (!cameraAvailable()) say(el('abkSetupStatus'), 'Для камеры откройте HTTPS-ссылку в Safari или Chrome.');
}
function removeLabels() {
  labels.replaceChildren();
  session?.visible.clear();
}
function liveVideo() {
  const video = camera.video;
  const track = camera.stream?.getVideoTracks()[0];
  return !document.hidden && tab === 'abkField' && camera.ready && track?.readyState === 'live' &&
    !track.muted && !video.paused && !video.ended && video.readyState >= 2 && video.videoWidth > 0;
}
function screenAngle() {
  return window.screen.orientation?.angle ?? window.orientation ?? 0;
}
function onOrientation(event) {
  const s = session;
  if (!s || s.method !== 'plan' || document.hidden) return;
  const now = performance.now();
  const elapsed = now-s.orientationAt;
  const sample = readPlanOrientationSample(event,s.angles,elapsed);
  if (!sample) return;
  const switched = s.angles && s.angles.source !== sample.source;
  if (switched && elapsed < SOURCE_GRACE_MS) return;
  if ((switched || sample.needsRealignment) && s.yaw !== null) {
    s.yaw = null;
    s.sourceChanged = true;
    fix.hidden = false;
    el('abkReaim').hidden = true;
    removeLabels();
  }
  s.angles = sample;
  s.orientationAt = now;
}
async function requestOrientation() {
  const api = window.DeviceOrientationEvent;
  if (!api) return false;
  if (typeof api.requestPermission !== 'function') return true;
  return await api.requestPermission() === 'granted';
}
function openPlantCard(tree, room) {
  if (card.open) return;
  el('abkPlantRoom').textContent = tree.floor+' этаж · '+room;
  el('abkPlantName').textContent = tree.name;
  el('abkPlantFact').textContent = tree.fact;
  el('abkPlantSpot').textContent = tree.spot;
  card.showModal();
}
function showCard(tree) {
  const s = session;
  if (!s || !liveVideo() || card.open) return;
  tick();
  if (!s.visible.has(tree.id)) return;
  openPlantCard(tree, floorCatalogue.get(tree.id)?.roomName || s.tagMap?.rooms.get(tree.room) || s.selection?.roomName);
}
function renderFixedPoints(floor, trees, rooms) {
  const names = new Map(rooms.map(room => [room.id, room.name]));
  floorCatalogue = new Map(trees.map(tree => [tree.id,{tree,roomName:names.get(tree.room)}]));
  el('abkFixedNames').replaceChildren(...trees.map(tree => {
    const room = names.get(tree.room);
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.tree = tree.id;
    button.textContent = tree.name;
    button.setAttribute('aria-label', tree.name + ' · ' + room);
    button.setAttribute('aria-haspopup', 'dialog');
    button.onclick = () => openPlantCard(tree, room);
    return button;
  }));
  el('abkFixedTitle').textContent = 'Точки по плану · ' + floor + ' этаж';
  el('abkFixedPoints').hidden = method !== 'plan' || trees.length === 0;
}
function draw(points) {
  const s = session;
  const remaining = new Map(Array.from(labels.children, b => [b.dataset.tree,b]));
  s.visible.clear();
  const w = labels.clientWidth, h = labels.clientHeight;
  const used = [];
  for (const {tree,x,y} of points) {
    let button = remaining.get(tree.id);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.dataset.tree = tree.id;
      button.textContent = tree.name;
      button.setAttribute('aria-haspopup','dialog');
      button.onclick = () => showCard(tree);
      labels.append(button);
    }
    remaining.delete(tree.id);
    s.visible.set(tree.id,tree);
    const bw = button.offsetWidth, bh = button.offsetHeight;
    const left = Math.max(0,Math.min(w-bw,x*w-bw/2));
    let below = y*h < bh+6;
    let top = below ? Math.min(h-bh,y*h+5) : y*h-bh-5;
    if (used.some(rect => left < rect.right && left+bw > rect.left && top < rect.bottom && top+bh > rect.top)) {
      below = !below;
      top = Math.max(0,Math.min(h-bh,below ? y*h+5 : y*h-bh-5));
    }
    button.dataset.below = String(below);
    button.style.setProperty('--tip',Math.max(4,Math.min(bw-4,x*w-left))+'px');
    button.style.left = left+'px'; button.style.top = top+'px';
    used.push({left,right:left+bw,top,bottom:top+bh});
  }
  for (const b of remaining.values()) b.remove();
}
function viewSize() {
  const view = el('abkLiveView');
  return {videoWidth:camera.video.videoWidth,videoHeight:camera.video.videoHeight,
    viewportWidth:view.clientWidth,viewportHeight:view.clientHeight};
}
function photoArea() {
  const area=photoAreas[level];
  return area && (!focusedRoom || focusedRoom===area.id) ? area : null;
}
function endLearning(message='') {
  if (session) session.learning=null;
  el('abkLiveView').classList.remove('abk-learning');
  el('abkLearnTree').value='';
  el('abkLearnTree').disabled=false;
  el('abkLearnCancel').disabled=false;
  el('abkLearnOpen').hidden=false;
  el('abkLearnOpen').setAttribute('aria-expanded','false');
  el('abkLearnPanel').hidden=true;
  el('abkLearnSave').hidden=true;
  say(el('abkLearnStatus'),message);
}
function hideLearning() {
  if (el('abkLearn').hidden) return;
  endLearning();
  el('abkLearn').hidden=true;
}
el('abkLearnOpen').onclick=()=>{
  const s=session;
  if (s?.photo?.state!=='ready' || !liveVideo() || photoArea()?.id!=='r11') return;
  s.learning={};
  say(el('abkLearnStatus'),'');
  el('abkLearnOpen').hidden=true;
  el('abkLearnOpen').setAttribute('aria-expanded','true');
  el('abkLearnPanel').hidden=false;
  el('abkLearnTree').focus({preventScroll:true});
};
el('abkLearnTree').onchange=()=>{
  if (!session?.learning) return;
  const id=el('abkLearnTree').value;
  el('abkLiveView').classList.toggle('abk-learning',!!id);
  el('abkLearnSave').hidden=!id;
  el('abkLearnSave').disabled=false;
  if (id) el('abkLiveView').scrollIntoView({block:'nearest'});
};
el('abkLearnCancel').onclick=()=>{
  if (!session?.learning?.saving) endLearning();
};
el('abkLearnSave').onclick=()=>{
  const s=session, step=s?.learning, id=el('abkLearnTree').value;
  if (!step || step.saving || !['t11','t12'].includes(id) || !liveVideo() || s.photo?.state!=='ready') return;
  step.saving=true;
  el('abkLearnSave').disabled=el('abkLearnTree').disabled=el('abkLearnCancel').disabled=true;
  say(el('abkLearnStatus'),'Проверяем, хватит ли деталей для повторного наведения…');
  s.photo.learn(id,camera.video,result=>{
    if (session!==s || s.learning!==step) return;
    step.saving=false;
    el('abkLearnCancel').disabled=el('abkLearnTree').disabled=el('abkLearnSave').disabled=false;
    if (result.ok) endLearning(result.message);
    else say(el('abkLearnStatus'),result.message);
  });
};
function photoHint(s) {
  const area=photoArea();
  if (!area) return '';
  if (s.photo?.state==='error') return 'Не удалось загрузить распознавание по фото. Можно повторить загрузку или выбрать место на плане.';
  if (s.photo?.state==='loading') return 'Загружаем ориентиры по фото · '+area.name+'.';
  if (area.id==='r11' && s.photo?.diagnostics?.scans>=6) {
    return 'Камера ищет стену. Отойдите на шаг, чтобы в кадр попал проём или стык панелей. Если подписи всё ещё нет, нажмите «Запомнить мой ракурс».';
  }
  return area.name+' · '+area.hint;
}
function updatePhotoScope(s) {
  const area=photoArea();
  if (s.photo && s.photo.room!==area?.id) {
    hideLearning();
    s.photo.stop();s.photo=null;
    removeLabels();s.lastPhoto='';
  }
}
function projectImageHit(tree, hit) {
  const {videoWidth:vw,videoHeight:vh,viewportWidth:w,viewportHeight:h}=viewSize();
  const scale=Math.min(w/vw,h/vh);
  return {tree,x:.5+(hit.x-.5)*vw*scale/w,y:.5+(hit.y-.5)*vh*scale/h};
}
function readPhotos(s, now) {
  const area=photoArea();
  if (!area) return false;
  if (!s.photo) s.photo=createPhotoReader(area.id);
  const hits=s.photo.update(camera.video,now);
  if (area.id==='r11' && s.photo.state==='ready') el('abkLearn').hidden=false;
  else hideLearning();
  el('abkRetryPhoto').hidden=s.photo.state!=='error';
  const points=[];
  for (const hit of hits) {
    const tree=floorCatalogue.get(hit.id)?.tree;
    if (tree?.floor===level && tree.room===area.id) points.push(projectImageHit(tree,hit));
  }
  if (!points.length) return false;
  if (s.selection && s.yaw===null) {
    const orientation=rearCameraOrientation(s.angles,screenAngle());
    fix.disabled=!s.sensorAllowed || !Number.isFinite(orientation?.bearingDeg) ||
      Math.abs(orientation.pitchDeg)>=65 || now-s.orientationAt>SENSOR_IDLE_MS;
  }
  draw(points);
  s.lastPhoto=points.map(p=>p.tree.name).join(', ');
  say(el('abkLiveStatus'),'По фото · '+level+' этаж · '+area.name+'. Коснитесь названия в кадре.');
  return true;
}
function turnHint(s, orientation) {
  if (!Number.isFinite(orientation.bearingDeg) || Math.abs(orientation.pitchDeg) > 40)
    return 'Наведите камеру на стену на высоте телефона.';
  const {origin, visibleTrees} = s.selection;
  const heading = orientation.bearingDeg + s.yaw;
  let nearest = null;
  for (const tree of visibleTrees) {
    const dx = tree.x-origin.x, dy = tree.y-origin.y;
    if (Math.hypot(dx,dy) <= 200) continue;
    const bearing = Math.atan2(dx,dy) * 180 / Math.PI;
    const delta = ((bearing-heading) % 360 + 540) % 360 - 180;
    if (!nearest || Math.abs(delta)<Math.abs(nearest.delta)) nearest={tree,delta};
  }
  if (!nearest) return 'С этого места точки за стеной или слишком близко. Отойдите и нажмите «Сменить место».';
  const {tree,delta} = nearest;
  if (Math.abs(delta)>8) {
    const degrees = Math.max(5,5*Math.round(Math.abs(delta)/5));
    return 'До «'+tree.name+'» по плану — поверните '+(delta>0?'вправо':'влево')+' примерно на '+degrees+'°.';
  }
  return '«'+tree.name+'» по плану впереди. '+(orientation.pitchDeg>0?'Опустите':'Поднимите')+' камеру к уровню горизонта.';
}
function sensorInfo(s) {
  if (s.method!=='plan' || !el('abkSensorDetails').open) return;
  const orientation = rearCameraOrientation(s.angles,screenAngle());
  const age = s.angles ? Math.floor((performance.now()-s.orientationAt)/1000) : null;
  const source = {relative:'датчик поворота',absolute:'абсолютная ориентация',compass:'компас'};
  const sensor = s.sensorError || (!s.sensorAllowed ? 'ожидаем разрешение' : !s.angles ? 'ожидаем показания' :
    source[s.angles.source]+' · '+(age<2?'сигнал получен':age+' с с последнего сигнала'));
  const heading = Number.isFinite(orientation?.bearingDeg) && s.yaw!==null
    ? Math.round(((orientation.bearingDeg+s.yaw)%360+360)%360)%360+'° по плану' : 'ориентир не подтверждён';
  say(el('abkSensorInfo'),(liveVideo()?'Есть изображение':'Ожидаем изображение')+' · '+sensor+' · '+heading+'.');
}
function drawPlan(s) {
  if (!s.selection || s.sensorError) {
    removeLabels();fix.disabled=true;
    const hint = s.tagError ? 'Чтение меток недоступно. Выберите кабинет на плане.' :
      'Выберите кабинет и встаньте в указанный проём или наведите камеру на тестовую метку.';
    say(el('abkLiveStatus'),s.poseConflict || photoHint(s) || s.sensorError || hint);
    return;
  }
  const orientation = rearCameraOrientation(s.angles,screenAngle());
  if (orientation && performance.now()-s.orientationAt > SENSOR_IDLE_MS) {
    removeLabels();fix.disabled=true;
    say(el('abkLiveStatus'),'Показания поворота давно не обновлялись. Слегка поверните телефон и проверьте датчики ниже.');
    return;
  }
  const canAim = s.sensorAllowed && Number.isFinite(orientation?.bearingDeg) && Math.abs(orientation.pitchDeg) < 65;
  fix.disabled = !canAim;
  if (s.yaw === null) {
    removeLabels();
    const msg = !s.sensorAllowed ? 'Запрашиваем доступ к датчикам…' :
      !orientation ? 'Слегка поверните телефон. Если датчик молчит, можно навести камеру на тестовую метку.' :
      !canAim ? 'Держите телефон примерно вертикально и наведите прицел на выбранный ориентир.' :
      s.sourceChanged ? 'Привязку направления нужно обновить. Наведитесь на тот же ориентир и подтвердите его ещё раз.' :
      s.selection.guideAim || 'Наведите прицел на выбранный ориентир на высоте телефона и подтвердите направление.';
    say(el('abkLiveStatus'),msg);
    return;
  }
  if (!orientation) { removeLabels(); return; }
  const {origin, visibleTrees, floor, roomId} = s.selection;
  const view = viewSize(), points = [];
  for (const tree of visibleTrees) {
    if (tree.floor !== floor || tree.room !== roomId) continue;
    const p = projectPlanPoint(origin,tree,orientation,s.yaw,view);
    if (p) points.push({tree,x:p.x,y:p.y});
  }
  draw(points);
  say(el('abkLiveStatus'),points.length ? 'Коснитесь названия. Если вы отошли, нажмите «Сменить место».' : turnHint(s,orientation));
}
function drawTag(s, hit, tree) {
  draw([projectImageHit(tree,hit)]);
  say(el('abkLiveStatus'),'Метка в кадре · '+tree.floor+' этаж · '+s.tagMap.rooms.get(tree.room)+'. Коснитесь названия.');
}
function readMarker(s, now) {
  if (!s.reader) return false;
  // Keep the orientation display responsive between the more expensive image reads.
  if (now >= s.nextScan) {
    s.nextScan = now + 190;
    try {
      s.hit = s.reader.read(camera.video);
    } catch {
      s.reader.reset();
      s.reader = null;
      s.hit = null;
      s.tagError = true;
      if (s.method === 'tags') stopSession('Не удалось прочитать кадр. Включите камеру ещё раз.');
    }
  }
  const tree = s.hit && s.tagMap.trees.get(s.hit.id);
  const otherFloor = tree && s.method === 'plan' && tree.floor !== level;
  el('abkTagFloorSwitch').hidden = !otherFloor;
  if (!tree) return false;
  hideLearning();
  s.photo?.clear();
  if (s.selection && (s.selection.floor!==tree.floor || s.selection.roomId!==tree.room)) {
    // A mark in a different room conflicts with the previous manual viewpoint.
    // Keep the browsed floor until the visitor confirms the change.
    applyPlanSelection(s,null);
    picker.reset();
    s.poseConflict='Метка относится к другому помещению. Для наведения без метки подтвердите своё место ещё раз.';
  }
  s.lastMarker = tree.name + ' · ' + tree.floor + ' этаж';
  if (otherFloor) {
    removeLabels();
    fix.disabled=true;
    say(el('abkLiveStatus'),'В кадре метка '+tree.floor+'-го этажа. Открыт '+level+'-й этаж.');
    say(el('abkTagFloorSwitch'),'Открыть '+tree.floor+' этаж');
  } else {
    drawTag(s,s.hit,tree);
  }
  return true;
}
function tick() {
  const s = session;
  if (!s || card.open) return;
  const now = performance.now();
  sensorInfo(s);
  if (!liveVideo()) {
    hideLearning();
    s.photo?.clear();
    removeLabels();fix.disabled=true;
    s.hit=null;el('abkTagFloorSwitch').hidden=true;
    if (s.receivedImage) {
      say(el('abkLiveStatus'),'Изображение с камеры приостановлено. Можно возобновить его с этого места.');
      el('abkResumeVideo').hidden=false;
    }
    if (s.openedAt && !s.receivedImage && now-s.openedAt>12000)
      stopSession('Камера включилась, но изображение не поступило. Нажмите «Включить камеру» ещё раз.');
    return;
  }
  s.receivedImage = true;
  if (s.videoTime !== camera.video.currentTime) {
    s.videoTime = camera.video.currentTime;
    s.lastVideoFrame = now;
  }
  if (now-s.lastVideoFrame > 1400) {
    hideLearning();
    s.photo?.clear();
    removeLabels(); fix.disabled=true;
    s.hit=null;el('abkTagFloorSwitch').hidden=true;
    el('abkResumeVideo').hidden=false;
    say(el('abkLiveStatus'),'Изображение с камеры не обновляется. Нажмите «Возобновить камеру».');
    return;
  }
  el('abkResumeVideo').hidden=true;
  if (readMarker(s,now) || session!==s) return;
  if (s.method === 'plan') {
    if (!readPhotos(s,now)) drawPlan(s);
  }
  else {
    removeLabels();
    say(el('abkLiveStatus'),s.reader ? 'Наведите камеру на одну метку целиком.' : 'Загружаем чтение меток…');
  }
}
function stopSession(message='') {
  const old = session;
  hideLearning();
  session = null;
  clearInterval(timer);
  window.removeEventListener('deviceorientation',onOrientation);
  window.removeEventListener('deviceorientationabsolute',onOrientation);
  old?.reader?.reset();
  old?.photo?.stop();
  el('abkRetryPhoto').hidden=true;
  old?.wifiRequest?.abort();
  el('abkTagFloorSwitch').hidden=true;
  el('abkWifiZone').hidden=true;
  if (camera.stream || camera.pending || camera.ready) camera.stop();
  if (card.open) card.close();
  removeLabels();
  live.hidden=true;setup.hidden=false;
  el('abkSetupPoints').append(el('abkFixedPoints'));
  el('abkSetupPicker').append(el('abkPicker'));
  say(el('abkSetupStatus'),message);
  updateSetup();
}
function cameraState(state) {
  if (!session) return;
  lastCameraMessage=state.detail || state.state;
  if (state.state==='error' || (state.state==='interrupted' && !state.stream)) {
    stopSession(state.detail.charAt(0).toUpperCase()+state.detail.slice(1));
  } else if (!state.ready) {
    removeLabels();
    fix.disabled=true;
    say(el('abkLiveStatus'),state.pending?'Ожидаем разрешение камеры…':state.detail);
  } else tick();
}
const camera = new CameraController({
  video:el('abkFieldVideo'), getMedia:options=>navigator.mediaDevices.getUserMedia(options),
  isHidden:()=>document.hidden || tab!=='abkField', onState:cameraState,
  bindVideo(video) {
    if (session) session.openedAt=performance.now();
    video.addEventListener('error',()=>{if(session && camera.video===video)stopSession('Ошибка видеопотока. Включите камеру ещё раз.');});
    video.addEventListener('pause',()=>{if(camera.video===video) removeLabels();});
  }
});
async function loadTagData() {
  const read = async path => {
    const result = await fetch(new URL(path,import.meta.url));
    if (!result.ok) throw new Error();
    return result.json();
  };
  const [trees,plan] = await Promise.all([read('../room/building-trees.json?v=7'),read('../room/plan.json')]);
  return {list:trees,trees:new Map(trees.map(t=>[t.id,t])),rooms:new Map(plan.rooms.map(r=>[r.id,r.name]))};
}
function useArea(floor, room='') {
  const s=session;
  if (!s || s.method!=='plan' || !picker) return;
  s.hit=null;
  s.nextScan=0;
  el('abkTagFloorSwitch').hidden=true;
  applyPlanSelection(s,null);
  picker.setFloor(floor,room);
  const url=new URL(location.href);
  url.hash='abk-camera-'+floor+(room?'-'+room:'');
  history.replaceState(null,'',url);
  tick();
}
el('abkTagFloorSwitch').onclick=()=>{
  const s=session;
  if (!s || !liveVideo()) return;
  s.nextScan=0;tick();
  const tree=s.tagMap?.trees.get(s.hit?.id);
  if (tree && tree.floor!==level) useArea(tree.floor,tree.room);
};

async function checkWifi(s, confirm=null) {
  if (!wifiEnabled || session!==s) return;
  s.wifiRequest?.abort();
  const request=new AbortController();
  s.wifiRequest=request;
  const timeout=setTimeout(()=>request.abort(),8000);
  const use=el('abkUseWifiZone'), status=el('abkWifiStatus');
  el('abkWifiZone').hidden=false;
  use.hidden=true;
  s.zone=null;
  say(status,'Проверяем зону подключения по Wi-Fi…');
  try {
    const response=await fetch('/api/wifi-zone',{cache:'no-store',signal:request.signal,redirect:'error'});
    if (!response.ok) throw new Error();
    const zone=await response.json();
    const data=await (tagData || (tagData=loadTagData().catch(error=>{tagData=null;throw error;})));
    if (session!==s || request!==s.wifiRequest || request.signal.aborted) return;
    if (zone?.status!=='zone' || !['1','2'].includes(zone.floor)) {
      say(status,'Wi-Fi: сеть пока не определила зону этого телефона.');
      return;
    }
    const room=typeof zone.room==='string' && data.list.some(t=>t.floor===zone.floor && t.room===zone.room) ? zone.room : '';
    const area=room ? zone.floor+' этаж · '+data.rooms.get(room) : zone.floor+' этаж';
    if (confirm && confirm.floor===zone.floor && confirm.room===room) {
      useArea(zone.floor,room);
      say(status,'По вашему подтверждению на плане открыта зона Wi-Fi: '+area+'. Для наведения укажите место в помещении.');
      return;
    }
    s.zone={floor:zone.floor,room};
    say(status,'Точка Wi-Fi обслуживает зону «'+area+'». Сигнал может доходить и до соседних помещений.');
    say(use,'Я в этой зоне · открыть план');
    use.hidden=false;
  } catch {
    if (session===s && request===s.wifiRequest) say(status,'Ответ от сети недоступен. Можно выбрать кабинет вручную.');
  } finally {clearTimeout(timeout);}
}
el('abkUseWifiZone').onclick=()=>{if(session?.zone)void checkWifi(session,session.zone);};
el('abkRetryWifi').onclick=()=>{if(session)void checkWifi(session);};
el('abkRetryPhoto').onclick=()=>{
  if (!session) return;
  session.photo?.stop();session.photo=null;
  el('abkRetryPhoto').hidden=true;tick();
};
async function enableTags(s) {
  try {
    const [lib, data] = await Promise.all([import('./abk-tags.js?v=field4'),tagData || (tagData=loadTagData())]);
    if (session!==s) return;
    const reader = await lib.createAbkTagReader(data.list);
    if (session!==s) {reader.reset();return;}
    s.tagMap=data;s.reader=reader;tick();
  } catch {
    tagData=null;
    s.tagError=true;
    if (session===s && s.method==='tags') stopSession('Не удалось загрузить чтение меток. Проверьте соединение и попробуйте снова.');
  }
}
function enablePlanSensor(s) {
  s.sensorError = '';
  el('abkRetrySensor').hidden = true;
  // Safari requires the permission call to happen during a visitor's tap.
  void requestOrientation().catch(()=>false).then(allowed=>{
    if (session!==s) return;
    s.sensorAllowed=allowed;
    if (!allowed) {
      s.sensorError='Для наведения по плану разрешите датчики движения. Метку с экрана или листа можно показать камере уже сейчас.';
      el('abkRetrySensor').hidden=!window.DeviceOrientationEvent;
    }
    tick();
  });
}
function applyPlanSelection(s, selection) {
  s.poseConflict='';
  s.selection = selection;
  s.yaw = null;
  removeLabels();
  el('abkLivePicker').hidden=!!selection;
  el('abkGoToPlace').hidden=!!selection;
  fix.hidden=!selection;
  fix.disabled=true;
  el('abkReticle').hidden=!selection;
  el('abkAimDetails').hidden=!selection;
  el('abkAimDetails').open=false;
  el('abkReaim').hidden=true;
  el('abkChangePlace').textContent=selection?'Сменить место':'Выключить камеру';
  el('abkPlaceLabel').textContent=selection ? selection.floor+' этаж · '+selection.roomName : 'Камера в АБК';
  if (!selection && s.method==='plan') {
    const area=photoArea();
    if (area) say(el('abkPlaceLabel'),level+' этаж · Ищем ориентиры · '+area.name);
    else if (!wifiEnabled) say(el('abkPlaceLabel'),'Этаж выбран на плане · связь с MikroTik не настроена');
  }
  if (selection?.guide) say(el('abkPlaceLabel'),selection.roomName+' · '+selection.guide);
  if (selection) picker.drawPreview(el('abkAimPreview'));
  else el('abkAimPreview').replaceChildren();
}
function startSession() {
  if (session || tab!=='abkField' || !cameraAvailable()) return;
  const selection = method==='plan' ? picker?.getSelection() : null;
  const s = {method,selection,yaw:null,angles:null,orientationAt:0,sensorAllowed:false,sensorError:'',nextScan:0,
    visible:new Map(),videoTime:-1,lastVideoFrame:performance.now()};
  session=s;
  setup.hidden=true;live.hidden=false;
  el('abkLivePicker').hidden=true;
  el('abkReaim').hidden=true;el('abkResumeVideo').hidden=true;
  el('abkRetrySensor').hidden=true;
  el('abkSensorDetails').hidden=method!=='plan';el('abkSensorDetails').open=false;
  say(el('abkLiveStatus'),'Ожидаем камеру…');
  // Both permission requests originate in this tap, even if the plan is loading.
  if (method==='plan') {
    el('abkLivePoints').append(el('abkFixedPoints'));
    el('abkLivePicker').append(el('abkPicker'));
    applyPlanSelection(s,selection);
    window.addEventListener('deviceorientation',onOrientation);
    window.addEventListener('deviceorientationabsolute',onOrientation);
    enablePlanSensor(s);
  } else {
    el('abkGoToPlace').hidden=true;
    el('abkPlaceLabel').textContent='Чтение меток АБК';
    el('abkChangePlace').textContent='Выключить камеру';
    fix.hidden=true;fix.disabled=true;
    el('abkAimDetails').hidden=true;el('abkReticle').hidden=true;
  }
  void camera.start();
  void enableTags(s);
  if (method==='plan' && wifiEnabled) void checkWifi(s);
  timer=setInterval(tick,method==='plan'?90:155);
  el('abkPlaceLabel').scrollIntoView?.({block:'start'});
}
fix.onclick=()=>{
  const s=session;
  if (!s?.selection || !s.sensorAllowed || !liveVideo() || performance.now()-s.orientationAt>SENSOR_IDLE_MS) return;
  const orientation=rearCameraOrientation(s.angles,screenAngle());
  if (!orientation || Math.abs(orientation.pitchDeg)>=65) return;
  s.yaw=calibratePlanYaw(s.selection.origin,s.selection.aim,orientation);
  if(s.yaw===null)return;
  s.sourceChanged=false;
  fix.hidden=true;el('abkAimDetails').open=false;el('abkReaim').hidden=false;tick();
};
el('abkResumeVideo').onclick=()=>{
  if (!session) return;
  stopSession();
  startSession();
};
el('abkSensorDetails').addEventListener('toggle',()=>{if(session)sensorInfo(session);});
el('abkRetrySensor').onclick=()=>{if(session?.method==='plan')enablePlanSensor(session);};
el('abkReaim').onclick=()=>{
  if (!session) return;
  session.yaw=null;el('abkReaim').hidden=true;fix.hidden=false;tick();
};
el('abkChangePlace').onclick=()=>{
  const selecting=method==='plan';
  stopSession();if(selecting)picker.reset();
  el('abkFieldPage').scrollIntoView?.({block:'start'});
};
el('abkGoToPlace').onclick=()=>{
  const panel=el('abkLivePicker');
  const button=panel.querySelector('.abkl-viewpoint:not([hidden]) button');
  const control=button || panel.querySelector('.abkl-room');
  if (control) {
    control.focus({preventScroll:true});
    (button ? button.parentElement : control).scrollIntoView({block:'center'});
  }
};
start.onclick=startSession;
el('abkFieldCopy').onclick=async()=>{
  const s=session;
  const v=camera.video;
  const lines=[
    'Камера АБК · 30.11 · '+location.hash,
    'Камера: '+(lastCameraMessage || 'ещё не запускалась')+' · '+v.videoWidth+'×'+v.videoHeight,
    'Датчик поворота: '+(s?.angles?'есть показания':s?.sensorError||'нет показаний'),
    'Место на плане: '+(s?.selection?.roomName || 'не указано'),
    'Направление: '+(s && s.yaw!==null?'подтверждено':'не подтверждено'),
    'Последняя прочитанная метка: '+(s?.lastMarker || 'нет'),
    'Распознавание по фото: '+(s?.photo?.state || 'не запущено')+' · последняя подпись: '+(s?.lastPhoto || 'нет'),
    'Кадров проверено: '+(s?.photo?.diagnostics?.scans ?? 0)+' · с совпадением: '+(s?.photo?.diagnostics?.matched ?? 0),
    'Ошибка распознавания: '+(s?.photo?.diagnostics?.error || 'нет'),
    'Подписи сейчас: '+(Array.from(labels.children,b=>b.textContent).join(', ') || 'нет'),
    'Wi-Fi: '+(wifiEnabled?el('abkWifiStatus').textContent||'ожидает запуска':'сеть АБК не подключена к этой версии'),
    'Состояние: '+(s?el('abkLiveStatus'):el('abkSetupStatus')).textContent
  ];
  const output=el('abkFieldReport');
  output.value=lines.join('\n');output.hidden=false;
  try {
    await navigator.clipboard.writeText(output.value);
    say(el('abkFieldCopied'),'Состояние скопировано.');
  } catch {
    output.focus();output.select();
    say(el('abkFieldCopied'),'Выделенный текст можно скопировать вручную.');
  }
};
el('abkClosePlant').onclick=()=>card.close();
card.addEventListener('close',tick);
window.addEventListener('abk-field-leave',()=>stopSession());
window.addEventListener('pagehide',()=>stopSession());
document.addEventListener('visibilitychange',()=>{
  if (document.hidden && session) stopSession('Камера приостановлена. Перед запуском проверьте своё место на плане.');
});
function followFieldLink() {
  const url=new URL(location.href);
  if (!url.hash) {
    const queryMode=url.searchParams.get('mode');
    if (!queryMode) {
      url.hash = 'floor-2';
      location.replace(url.href);
      return;
    }
    const route={
      abk:'abk-camera', 'abk-tags':'abk-tags', 'room7-photo':'room7-photo',
      live:'garden-camera', demo:'garden-demo'
    }[queryMode] || 'abk-camera';
    url.searchParams.delete('mode');
    url.hash=route;
    history.replaceState(null,'',url);
  }
  const hash=location.hash;
  const floorMatch=fieldHash.exec(hash);
  if (!floorMatch && hash!=='#abk-tags') {
    if (hash==='#catalog') showTab('catalog');
    else if (hash==='#room7-photo' || hash==='#garden-camera' || hash==='#garden-demo') {
      const photo=hash==='#room7-photo';
      const nextMode=photo?'room':hash==='#garden-demo'?'demo':'live';
      if (photo!==roomSelected || (!photo && mode!==nextMode)) setMode(nextMode);
      showTab('camera');
    } else if (hash!=='#garden' && !/^#floor-[12]$/.test(hash)) {
      location.replace('#abk-camera');
    }
    return;
  }
  stopSession();
  if (cameraEngine.ready || cameraEngine.pending || cameraEngine.stream) cameraEngine.stop();
  method=floorMatch?'plan':'tags';
  el('abkFixedPoints').hidden=true;
  level=floorMatch?.[1] || level;
  const requestedRoom=floorMatch?.[2] || '';
  focusedRoom=requestedRoom;
  showTab('abkField');
  for (const [id,value] of [['abkPlanMode','plan'],['abkTagsMode','tags']]) {
    const link=el(id);
    if(value===method)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
  }
  el('abkPicker').hidden=method!=='plan';el('abkTagSetup').hidden=method!=='tags';
  el('abkFieldIntro').textContent=method==='plan' ? planIntro :
    'Для обхода обоих этажей наведите камеру на метку у растения.';
  el('abkBackToFloor').href='#floor-'+level;
  if (method==='plan') {
    if (!picker) picker=createPlanPicker(el('abkPicker'),{floor:level,roomId:requestedRoom,onFloorPoints:renderFixedPoints,onChange:(choice,activeFloor,activeRoom)=>{
      focusedRoom=activeRoom;
      level=activeFloor;el('abkBackToFloor').href='#floor-'+level;el('abkPlanMode').href='#abk-camera-'+level;
      const area=photoArea();
      if (area && focusedRoom) {
        say(el('abkFieldIntro'),area.name+' · '+level+' этаж. Нажмите «Включить камеру». '+area.hint);
      } else {
        say(el('abkFieldIntro'),planIntro);
      }
      if (session?.method==='plan') {
        updatePhotoScope(session);
        el('abkRetryPhoto').hidden=session.photo?.state!=='error';
        if (!choice && area) say(el('abkPlaceLabel'),level+' этаж · Ищем ориентиры · '+area.name);
        else if (!choice) say(el('abkPlaceLabel'),level+' этаж · Место на плане');
      }
      if (session?.method==='plan' && choice && !session.selection) {
        applyPlanSelection(session,choice);
        tick();
        el('abkPlaceLabel').scrollIntoView({block:'start'});
      } else if (choice && !session && !setup.hidden) {
        start.scrollIntoView({block:'nearest'});
      }
      updateSetup();
    }});
    else picker.setFloor(level,requestedRoom);
  }
  updateSetup();
}
window.addEventListener('hashchange',followFieldLink);
followFieldLink();
