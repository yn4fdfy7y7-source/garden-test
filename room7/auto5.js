import {createPhotoReader} from './auto5-reader.js?v=auto5c';
const $=id=>document.getElementById(id);
const video=$('camera'), phone=$('phone'), status=$('status'), fix=$('fix');
const ns='http://www.w3.org/2000/svg';
const names=new Map();
const screenShare=!!navigator.mediaDevices?.getDisplayMedia;
$('screen').hidden=$('info').hidden=!screenShare;
function say(el,text){if(el.textContent!==text)el.textContent=text}
function project(x,y){return [41+x*72,40+(5.945-y)*72]}
async function setup(){
  const [rooms,trees]=await Promise.all(['plan','building-trees'].map(async name=>{
    const response=await fetch('../room/'+name+'.json');
    if(!response.ok)throw new Error('plan');
    return response.json();
  }));
  const office=rooms.rooms.find(room=>room.id==='r11' && room.floor==='2');
  const x0=Math.min(...office.poly.map(p=>p[0])),y0=Math.min(...office.poly.map(p=>p[1]));
  for(const tree of trees.filter(t=>t.room===office.id)){
    names.set(tree.id,tree.name);
    const [x,y]=project((tree.x-x0)/1000,(tree.y-y0)/1000);
    const pin=document.createElementNS(ns,'circle'), label=document.createElementNS(ns,'text');
    pin.setAttribute('cx',x);pin.setAttribute('cy',y);pin.setAttribute('r',8);
    pin.setAttribute('fill',x<185?'#078060':'#b6561d');
    label.setAttribute('x',x+(x<185?48:-48));label.setAttribute('y',y+6);
    label.textContent=tree.name;
    $('anchors').append(pin,label);
  }
  if(names.size!==2)throw new Error('anchors');
}
let stream,reader,interval,generation=0,lastVideo=-1,lastFrame=0,previous=null;
function hideLocation(message){
  phone.setAttribute('visibility','hidden');
  fix.dataset.live='false';say(fix,message);
}
function position(p){
  if(!p){
    previous=null;
    hideLocation('Положение не определено. На плане показаны только места меток.');
    return;
  }
  // Reject isolated matches, large instantaneous jumps and stale observations.
  if(!previous || p.time!==previous.time){
    const old=previous;
    previous=p;
    if(!old || p.time-old.time>1000 || Math.hypot(p.x-old.x,p.y-old.y)>.30+.002*(p.time-old.time)){
      hideLocation('Проверяем положение по следующему кадру…');return;
    }
    const [x,y]=project(p.x,p.y);
    phone.setAttribute('transform','translate('+x+' '+y+') rotate('+p.bearing+')');
    phone.setAttribute('visibility','visible');
    fix.dataset.live='true';
    say(fix,'Камера на плане · '+p.inliers+' совпадений с 3D-картой');
  }
}
function labels(hits){
  const area=$('labels'), w=area.clientWidth,h=area.clientHeight;
  const scale=Math.min(w/video.videoWidth,h/video.videoHeight);
  const old=new Map([...area.children].map(node=>[node.dataset.id,node]));
  for(const hit of hits){
    if(!names.has(hit.id))continue;
    const node=old.get(hit.id)||document.createElement('span');
    old.delete(hit.id);
    if(!node.parentElement){node.dataset.id=hit.id;node.textContent=names.get(hit.id);area.append(node)}
    const x=w/2+(hit.x-.5)*scale*video.videoWidth,y=h/2+(hit.y-.5)*scale*video.videoHeight;
    node.style.left=Math.max(node.offsetWidth/2,Math.min(w-node.offsetWidth/2,x))+'px';
    node.style.top=Math.max(node.offsetHeight,y-7)+'px';
  }
  for(const node of old.values())node.remove();
}
function stop(message='Камера выключена'){
  generation++;clearInterval(interval);reader?.stop();reader=null;
  stream?.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;
  $('start').hidden=false;$('stop').hidden=true;
  $('screen').disabled=$('open').disabled=false;
  $('details').hidden=true;
  $('motion').hidden=true;
  lastVideo=-1;position(null);labels([]);say(status,message);
}
function tick(){
  const now=performance.now();
  if(video.currentTime!==lastVideo){lastVideo=video.currentTime;lastFrame=now}
  if(!stream?.active || video.paused || video.readyState<2 || stream.getVideoTracks()[0]?.muted || now-lastFrame>1100){
    $('motion').hidden=$('details').hidden=true;
    reader.clear();labels([]);position(null);say(status,'Ожидаем обновления видео…');return;
  }
  const hits=reader.update(video,now);
  const d=reader.diagnostics;
  if(reader.state==='error'){stop('Ошибка распознавания. '+d.error);return}
  const pose=reader.pose;
  const movement=reader.motion;
  $('motion').hidden=false;
  say($('motion'),movement ? (movement.shift>.006?'Виден сдвиг изображения':'Кадр стабилен') :
    'Видео идёт · движение пока не определено');
  labels(hits);position(pose);
  $('details').hidden=!d.scans;
  if(d.scans)say($('details'),video.videoWidth+'×'+video.videoHeight+' · кадров '+d.scans+
    ' · деталей '+(d.features??0)+' · пар с картой '+(d.pairs??0)+' · '+(d.latency??0)+' мс');
  if(reader.state==='loading')say(status,'Загружаем карту кабинета…');
  else if(!d.metric)say(status,'3D-карта недоступна. Работает только поиск подписей по фото.');
  else if(hits.length)say(status,'В кадре · '+hits.map(h=>names.get(h.id)).join(' и '));
  else if(pose)say(status,'Кабинет распознан. Метки в кадре не подтверждены.');
  else if(!d.scans)say(status,'Проверяем первые кадры…');
  else if(d.latency>=1000)say(status,'Обработка кадра заняла больше секунды. Положение устарело.');
  else if(d.features<19)say(status,'Камера работает. В кадре мало различимых деталей.');
  else if(d.pairs<19)say(status,'Кабинет пока не опознан. Не хватает совпадений с картой.');
  else if(!d.fits)say(status,'Есть похожие детали, но их расположение не совпало с 3D-картой.');
  else say(status,'Положение пока неоднозначно. Продолжаем проверку.');
}
async function start(screen){
  if(stream || $('open').disabled)return;
  const token=++generation;
  $('open').disabled=$('screen').disabled=true;$('stop').hidden=false;
  say(status,screen?'Ожидаем выбора окна…':'Ожидаем разрешения на камеру…');
  try{
    if(!navigator.mediaDevices?.getUserMedia && !screen)throw new Error('camera-unavailable');
    let src;
    if(screen)src=await navigator.mediaDevices.getDisplayMedia({video:{displaySurface:'window'},audio:false,monitorTypeSurfaces:'exclude',selfBrowserSurface:'exclude'});
    else {
      try{
        src=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:960}},audio:false});
      }catch(error){
        if(error.name!=='OverconstrainedError' || token!==generation)throw error;
        src=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'},audio:false});
      }
    }
    if(token!==generation || document.hidden){src.getTracks().forEach(t=>t.stop());return}
    stream=src;
    const track=stream.getVideoTracks()[0];
    if(!screen && track.getSettings().facingMode==='user'){stop('Выбрана передняя камера. Нужна задняя камера телефона.');return}
    track.onended=()=>{if(token===generation)stop('Видео остановлено.')};
    video.muted=true;video.playsInline=true;video.srcObject=stream;
    const watchdog=setTimeout(()=>{if(token===generation)stop('Камера не запустилась. Нажмите «Включить камеру» в Safari или Chrome.')},10000);
    try {await video.play()} finally {clearTimeout(watchdog)}
    if(token!==generation)return;
    $('start').hidden=true;
    reader=createPhotoReader('r11',{trackPosition:true});interval=setInterval(tick,100);tick();
  }catch(e){
    if(token!==generation)return;
    stop(e.name==='NotAllowedError'?'Проверьте разрешение на камеру в Safari или Chrome и нажмите «Включить камеру».':
      e.name==='NotFoundError'?'Камера не найдена. Для трансляции выберите окно с экраном телефона.':'Видео недоступно. Проверьте доступ к камере и защищённое соединение.');
  }
}
$('stop').onclick=()=>stop();
window.addEventListener('pagehide',()=>stop());
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop('Показ приостановлен. Включите видео снова.')});
$('open').disabled=$('screen').disabled=true;
setup().then(()=>{
  $('open').disabled=$('screen').disabled=false;
  $('open').onclick=()=>start(false);$('screen').onclick=()=>start(true);
  say(status,'Камера выключена');
  if(navigator.maxTouchPoints>0 && navigator.mediaDevices?.getUserMedia){
    if(!document.hidden)start(false);
    else document.addEventListener('visibilitychange',()=>{if(!document.hidden)start(false)},{once:true});
  }
}).catch(()=>say(status,'Не удалось загрузить план. Откройте страницу через сервер проекта.'));
