// The worker localizes points on a photographed wall. Check its asynchronous
// result against the current view before placing a label over live video.
import { createViewTracker } from './view-guard.js?v=field4';
import { startCameraWorker } from './camera-worker.js';

function align(stamp, current, anchors, tracker) {
  if (stamp.w !== current.w || stamp.h !== current.h) return [];
  if (stamp === current) return anchors;
  let changed = 0, samples = 0;
  for (let i=0; i<stamp.data.length; i+=5) {
    if (Math.abs(stamp.data[i]-current.data[i])>14) changed++;
    samples++;
  }
  if (changed < samples*.018) {
    return anchors.filter(({x,y}) => {
      const cx=Math.round(x*(stamp.w-1)), cy=Math.round(y*(stamp.h-1));
      let different=0, count=0;
      for (let v=Math.max(0,cy-6); v<=Math.min(stamp.h-1,cy+6); v+=2) {
        for (let u=Math.max(0,cx-6); u<=Math.min(stamp.w-1,cx+6); u+=2) {
          const i=v*stamp.w+u;
          if (Math.abs(stamp.data[i]-current.data[i])>18) different++;
          count++;
        }
      }
      return different <= count*.10;
    });
  }
  const transform=tracker.compare(stamp,current);
  if (!transform.ok) return [];
  const result=[];
  for (const anchor of anchors) {
    const pos=transform.map(anchor.x,anchor.y);
    if (pos) result.push({...anchor,...pos});
  }
  return result;
}

export function createPhotoReader(room, {trackPosition=false}={}) {
  const tracker=createViewTracker();
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  let state='loading', worker, deadline;
  let pending=null, queued=null, evidence=null, current=null, lastTime=-1;
  let nextScan=0, attempt=0;
  const sizes=[960,720,600,480];
  // Small grayscale observations bridge the latency of an actual wall match.
  // A chain is only eligible while its source and every intermediate view are
  // still available, and every link must confirm the local anchor.
  const history=[];
  const diagnostics={scans:0,matched:0,error:'',metric:false};
  let pose=null;
  let motion=null;
  const acceptedIds=room==='r11' ? ['t11','t12'] : ['t07','t08'];

  function finishLearning(job, ok, message) {
    if (!job?.onComplete) return;
    const callback=job.onComplete;
    job.onComplete=null;
    callback({id:job.learnId,ok,message});
  }
  function clear() {
    pose=null;
    motion=null;
    evidence=null; current=null; lastTime=-1; history.length=0;
    const waiting=queued;
    queued=null;
    if (pending) pending.discard=true;
    finishLearning(waiting,false,'Запись прервана. Наведите камеру снова.');
    finishLearning(pending,false,'Запись прервана. Наведите камеру снова.');
  }
  function end(nextState='stopped',error='') {
    state=nextState;
    if (error) diagnostics.error=String(error).slice(0,150);
    clearTimeout(deadline);
    worker?.terminate();
    worker=null;clear();pending=null;
    canvas.width=canvas.height=0;
  }
  function armTimeout(ms,message) {
    clearTimeout(deadline);
    deadline=setTimeout(()=>end('error',message),ms);
  }
  function capture(video, edge) {
    const scale=Math.min(1,edge/Math.max(video.videoWidth,video.videoHeight));
    const w=Math.round(video.videoWidth*scale), h=Math.round(video.videoHeight*scale);
    if (canvas.width!==w) canvas.width=w;
    if (canvas.height!==h) canvas.height=h;
    ctx.drawImage(video,0,0,w,h);
    const {buffer}=ctx.getImageData(0,0,w,h).data;
    return {type:'frame',width:w,height:h,buffer};
  }
  function dispatch(job) {
    const packet=job.packet;
    delete job.packet;
    pending=job;
    worker.postMessage(packet,[packet.buffer]);
    armTimeout(15000,'Превышено время обработки кадра.');
  }
  // Only the explicitly confirmed frame can be learned, even if a previous
  // recognition still occupies the worker while the visitor turns the phone.
  function learn(id,video,onComplete) {
    if (typeof onComplete!=='function') return false;
    if (state!=='ready' || room!=='r11' || !acceptedIds.includes(id) ||
        !video?.videoWidth || !video.videoHeight || queued || pending?.learnId) {
      onComplete({id,ok:false,message:'Не удалось записать ракурс. Попробуйте ещё раз.'});
      return false;
    }
    try {
      const packet=capture(video,sizes[0]);
      packet.learnId=id;
      const job={packet,learnId:id,onComplete};
      if (pending) queued=job;
      else dispatch(job);
      return true;
    } catch {
      if (pending?.onComplete===onComplete) pending.onComplete=null;
      onComplete({id,ok:false,message:'Не удалось получить кадр с камеры.'});
      return false;
    }
  }
  try {
    worker=startCameraWorker(new URL('./photo-landmarks/auto5-worker.js?v=auto5c',import.meta.url));
    worker.onerror=event=>end('error',event.message||'Ошибка модуля распознавания.');
    worker.onmessageerror=()=>end('error','Не удалось прочитать ответ распознавания.');
    worker.onmessage=({data})=>{
      clearTimeout(deadline);
      if (data?.type==='ready') {state='ready';diagnostics.metric=!!data.metric;return;}
      if (data?.type!=='result' || !pending || !Array.isArray(data.anchors)) {
        end('error',data?.message||'Неожиданный ответ модуля распознавания.');return;
      }
      const source=pending;pending=null;
      const received=performance.now();
      if (source.learnId) {
        evidence=null;
        const saved=data.learn?.ok===true && data.learn.id===source.learnId;
        finishLearning(source,saved,data.learn?.message||'Не удалось записать ракурс.');
      } else if (!source.discard) {
        diagnostics.scans++;
        if (data.stats) Object.assign(diagnostics,data.stats,{latency:Math.round(received-source.time)});
        pose=data.pose ? {...data.pose,time:source.time} : null;
        const anchors=data.anchors.filter(a=>acceptedIds.includes(a.id) &&
          Number.isFinite(a.x)&&Number.isFinite(a.y)&&a.x>=0&&a.x<=1&&a.y>=0&&a.y<=1);
        if (anchors.length) {
          diagnostics.matched++;
          evidence={source,anchors,expires:source.time+3500};
        } else {
          if (!pose) attempt=(attempt+1)%sizes.length;
          if (evidence) evidence.expires=Math.min(evidence.expires,received+1100);
        }
      }
      nextScan=received+90;
      if (queued && state==='ready') {
        const job=queued;queued=null;
        try {dispatch(job);} catch {end('error','Не удалось передать кадр.');}
      }
    };
    worker.postMessage({type:'init',room,trackPosition});
    armTimeout(75000,'Истекло время загрузки ориентиров.');
  } catch (error) {end('error',error.message);}
  function locate() {
    const {source,anchors}=evidence;
    const previous=evidence.compared;
    // Once a match is on screen, track one step. Periodically try the
    // original observation again so small estimates cannot compound forever.
    const recent=current.time-source.time<=2400;
    if (previous && recent && current.time-previous.time<=340 && current.time-evidence.lastDirect<450) {
      const step=align(previous,current,evidence.visible,tracker);
      if (step.length) return step;
    }
    let visible=align(source.stamp,current,anchors,tracker);
    evidence.lastDirect=current.time;
    if (visible.length) return visible;
    // During a handheld pan the original camera frame may be outside the
    // tracker's search radius by the time a worker responds. Replay the
    // intervening verified measurements and continue from the last such frame.
    let stamp=previous || source.stamp;
    visible=evidence.visible || anchors;
    const start=history.indexOf(stamp);
    if (!recent || start<0) return [];
    for (let i=start+1;i<history.length && visible.length;i++) {
      const next=history[i];
      if (next.time-stamp.time>340) return [];
      visible=align(stamp,next,visible,tracker);
      stamp=next;
    }
    return visible;
  }
  function update(video, now) {
    if (state!=='ready') return [];
    try {
      if (!current || video.currentTime!==lastTime) {
        lastTime=video.currentTime;
        const packet=!pending && now>=nextScan ? capture(video,sizes[attempt]) : null;
        // Derive both the worker image and its tracking stamp from the same
        // exposure, even if the camera delivers new pixels between canvas reads.
        current=tracker.capture(packet ? canvas : video);
        if (!current) {clear();return [];}
        current.time=now;
        const prior=history[history.length-1];
        if (trackPosition && prior && now-prior.time<360 && prior.w===current.w && prior.h===current.h) {
          const change=tracker.compare(prior,current);
          motion=change.ok ? {time:now,shift:change.motion,points:change.inliers} : null;
        } else motion=null;
        history.push(current);
        if (history.length>26) history.shift();
        if (packet) dispatch({packet,stamp:current,time:now});
      }
      if (!evidence || now>evidence.expires) return [];
      if (evidence.compared!==current) {
        evidence.visible=locate();
        evidence.compared=current;
        if (!evidence.visible.length) {evidence=null;return [];}
      }
      return evidence.visible;
    } catch (error) {end('error',error.message);return [];}
  }
  return {room, update, learn, clear, stop:end, get state(){return state;},
    get motion(){return motion && performance.now()-motion.time<400 ? {...motion} : null;},
    get pose(){return pose && performance.now()-pose.time<1000 ? {...pose} : null;},
    get diagnostics(){return {...diagnostics};}};
}
