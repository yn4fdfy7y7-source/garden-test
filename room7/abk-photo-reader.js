// The worker localizes points on a photographed wall. Check its asynchronous
// result against the current view before placing a label over live video.
import { createViewTracker } from './view-guard.js?v=field4';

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

export function createPhotoReader(room) {
  const tracker=createViewTracker();
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  let state='loading', worker, deadline;
  let pending=null, evidence=null, current=null, lastTime=-1;
  let nextScan=0, attempt=0;
  const sizes=[960,720,600];
  function clear() {
    evidence=null; current=null; lastTime=-1;
    // Discard a result from before a QR reading, stall or interruption.
    if (pending) pending.discard=true;
  }
  function end(nextState='stopped') {
    state=nextState;
    clearTimeout(deadline);
    worker?.terminate();
    worker=null;pending=null;clear();
    canvas.width=canvas.height=0;
  }
  function armTimeout(ms) {
    clearTimeout(deadline);
    deadline=setTimeout(()=>end('error'),ms);
  }
  try {
    worker=new Worker(new URL('./photo-landmarks/worker.js?v=wall1',import.meta.url));
    worker.onerror=worker.onmessageerror=()=>end('error');
    worker.onmessage=({data})=>{
      clearTimeout(deadline);
      if (data.type==='ready') {state='ready';return;}
      if (data.type!=='result' || !pending) {end('error');return;}
      const source=pending;pending=null;
      if (source.discard) return;
      const anchors=data.anchors.filter(a=>Number.isFinite(a.x)&&Number.isFinite(a.y)&&a.x>=0&&a.x<=1&&a.y>=0&&a.y<=1);
      const received=performance.now();
      if (anchors.length) {
        evidence={source,anchors,expires:source.time+3500};
      } else {
        attempt=(attempt+1)%sizes.length;
        // Briefly bridge a missed scan while the wall is still independently
        // verified in each live frame. A scene change invalidates it immediately.
        if (evidence) evidence.expires=Math.min(evidence.expires,received+1100);
      }
      nextScan=received+90;
    };
    worker.postMessage({type:'init',room});
    armTimeout(75000);
  } catch {end('error');}
  function update(video, now) {
    if (state!=='ready') return [];
    try {
      if (!current || video.currentTime!==lastTime) {
        lastTime=video.currentTime;
        current=tracker.capture(video);
        if (!current) {clear();return [];}
        if (!pending && now>=nextScan) {
          const scale=Math.min(1,sizes[attempt]/Math.max(video.videoWidth,video.videoHeight));
          const w=Math.round(video.videoWidth*scale), h=Math.round(video.videoHeight*scale);
          if (canvas.width!==w) canvas.width=w;
          if (canvas.height!==h) canvas.height=h;
          ctx.drawImage(video,0,0,w,h);
          const {buffer}=ctx.getImageData(0,0,w,h).data;
          pending={stamp:current,time:now};
          worker.postMessage({type:'frame',width:w,height:h,buffer},[buffer]);
          armTimeout(10000);
        }
      }
      if (!evidence || now>evidence.expires) return [];
      if (evidence.compared!==current) {
        evidence.compared=current;
        evidence.visible=align(evidence.source.stamp,current,evidence.anchors,tracker);
        if (!evidence.visible.length) {evidence=null;return [];}
      }
      return evidence.visible;
    } catch {end('error');return [];}
  }
  return {room, update, clear, stop:end, get state(){return state;}};
}
