// Private, room-specific viewpoints. Store sparse feature descriptors and one
// average center color for occlusion checks. Camera images never enter IndexedDB.
const ids = ['t11', 't12'];
const maxFeatures = 280;
const storeName = 'room5';

function openStore() {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => finish(null), 4000);
    function finish(db) {
      if (settled) { db?.close(); return; }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    }
    try {
      const request = indexedDB.open('garden-onsite-landmarks-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        finish(db);
      };
      request.onerror = () => finish(null);
    } catch { finish(null); }
  });
}

// Read and replace the slot in one transaction so two tabs keep the same cap.
function accessSlot(db, id, append) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction(storeName, append ? 'readwrite' : 'readonly');
    const store = tx.objectStore(storeName);
    const request = store.get(id);
    let rows;
    const timer = setTimeout(() => {
      try { tx.abort(); } catch { /* already finished */ }
      reject(new Error('Storage timeout'));
    }, 3500);
    request.onsuccess = () => {
      rows = Array.isArray(request.result) ? request.result.slice(-2).filter(validRow) : [];
      if (append) {
        rows = rows.concat(append).slice(-2);
        store.put(rows,id);
      }
    };
    tx.oncomplete = () => { clearTimeout(timer); resolve(rows); };
    tx.onabort = tx.onerror = () => { clearTimeout(timer); reject(tx.error || new Error('Storage unavailable')); };
  });
}

function validRow(row) {
  return row?.xy instanceof Uint16Array && row.xy.length>=60 && row.xy.length<=maxFeatures*2 &&
    row.xy.length%2===0 && row.descriptors instanceof Uint8Array && row.descriptors.length===row.xy.length*16 &&
    Array.isArray(row.center) && row.center.length===2 && row.center.every(v=>Number.isInteger(v) && v>=12 && v<=1024) &&
    Array.isArray(row.color) && row.color.length===3 && row.color.every(v=>Number.isFinite(v) && v>=0 && v<=255);
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function centerColor(scene, rgba, x, y) {
  const r=Math.max(3,Math.round(Math.min(scene.w,scene.h)*.018));
  const cx=Math.round(x*(scene.w-1)), cy=Math.round(y*(scene.h-1));
  const sum=[0,0,0];
  let n=0;
  for (let j=Math.max(0,cy-r);j<=Math.min(scene.h-1,cy+r);j+=3) {
    for (let i=Math.max(0,cx-r);i<=Math.min(scene.w-1,cx+r);i+=3) {
      const offset=4*(j*scene.w+i);
      for (let c=0;c<3;c++) sum[c]+=rgba[offset+c];
      n++;
    }
  }
  return sum.map(v=>Math.round(v/n));
}

function visibleColor(before, after) {
  const brightness=c=>c.reduce((a,b)=>a+b,0)+24;
  const a=brightness(before), b=brightness(after);
  // Preserve tinted walls across moderate exposure shifts. A close hand, dark
  // foreground or bright covering often differs even on a nearly textureless spot.
  return b/a>.5 && b/a<1.9 && before.every((v,i)=>Math.abs((v+8)/a-(after[i]+8)/b)<.065);
}

function sampleRow(scene, rgba) {
  const cx=Math.round(scene.w/2), cy=Math.round(scene.h/2);
  const span=Math.min(scene.w,scene.h);
  const rx=Math.min(span*.42,scene.w*.32), ry=Math.min(span*.40,scene.h*.31);
  const cell=Math.max(4,Math.round(span/90)), buckets=new Map();
  // Interleave spatial cells. Each part of the local wall gets a chance even
  // when one object (e.g. a monitor) has hundreds of strong keypoints.
  for (let i=0;i<scene.xy.length;i++) {
    const {x,y}=scene.xy[i];
    if (((x-cx)/rx)**2+((y-cy)/ry)**2>1) continue;
    const key=Math.floor(x/cell)+','+Math.floor(y/cell);
    if (!buckets.has(key)) buckets.set(key,i);
  }
  const indices=Array.from(buckets.values());
  if (indices.length<30) return null;
  const xy=new Uint16Array(Math.min(maxFeatures,indices.length)*2);
  const descriptors=new Uint8Array(xy.length*16);
  const sectors=new Set();
  let nearby=0;
  for (let n=0;n<xy.length/2;n++) {
    const i=indices[Math.floor(n*indices.length/(xy.length/2))], {x,y}=scene.xy[i];
    xy[2*n]=Math.round(x); xy[2*n+1]=Math.round(y);
    descriptors.set(scene.descriptors.subarray(i*32,i*32+32),n*32);
    sectors.add(Math.floor((x-cx+rx)/rx*2)+','+Math.floor((y-cy+ry)/ry*2));
    if (Math.hypot(x-cx,y-cy)<Math.min(span*.22,105)) nearby++;
  }
  if (sectors.size<4 || nearby<5) return null;
  return {xy,descriptors,center:[cx,cy],color:centerColor(scene,rgba,.5,.5)};
}

function asReference(row, key) {
  // The physical point can sit on plain paint immediately above a fitted
  // counter. The shared solver only permits this extrapolation with extra
  // inliers, adequate plane area and support within 115 pixels of the point.
  const supportMarginPx=Math.min(95,.32*Math.min(...row.center));
  const bytes=new Uint8Array(row.xy.buffer,row.xy.byteOffset,row.xy.byteLength);
  return {coordinates:base64(bytes),descriptors:base64(row.descriptors),labels:{[key]:row.center},supportMarginPx};
}

export function createOnsiteLandmarks(buildMatcher) {
  const slots = new Map(ids.map(id=>[id,[]]));
  let match=()=>[], lookup=new Map(), db;
  function rebuild() {
    const refs=[];
    lookup=new Map();
    for (const [id,rows] of slots) rows.forEach((row,i)=>{
      const key=id+'-'+i;
      refs.push(asReference(row,key));
      lookup.set(key,{id,row});
    });
    match=buildMatcher(refs);
  }
  const loaded=openStore().then(async storage=>{
    db=storage;
    if (!db) return;
    const rows=await Promise.all(ids.map(id=>accessSlot(db,id)));
    ids.forEach((id,i)=>slots.set(id,rows[i]));
    rebuild();
  }).catch(()=>{ db=null; });

  function hitsFor(scene,rgba) {
    const found=[];
    for (const hit of match(scene)) {
      const {id,row}=lookup.get(hit.id);
      if (hit.inliers>=18 && visibleColor(row.color,centerColor(scene,rgba,hit.x,hit.y))) found.push({...hit,id});
    }
    return found;
  }
  function merge(publicHits, local) {
    const out=publicHits.slice();
    for (const id of ids) {
      const hits=local.filter(hit=>hit.id===id).sort((a,b)=>b.inliers-a.inliers);
      if (!hits.length || out.some(h=>h.id===id)) continue;
      const best=hits[0];
      if (hits.some(h=>h.inliers>=.7*best.inliers && Math.hypot(h.x-best.x,h.y-best.y)>.075)) continue;
      if (out.some(h=>Math.hypot(h.x-best.x,h.y-best.y)<.09)) continue;
      out.push(best);
    }
    return out;
  }
  function reply(id,ok,message) { return {anchors:[],learn:{id,ok,message}}; }

  async function learn(scene,publicHits,id,rgba) {
    if (!ids.includes(id)) return reply(id,false,'Ориентир доступен только для кабинета № 5.');
    const others=merge(publicHits,hitsFor(scene,rgba)).filter(h=>h.id!==id);
    if (others.some(h=>Math.hypot(h.x-.5,h.y-.5)<.09))
      return reply(id,false,'Здесь уже находится другая табличка. Наведите прицел на выбранное место.');
    const row=sampleRow(scene,rgba);
    const weak='Мало различимых деталей. Захватите в кадр часть проёма или угол стены и повторите.';
    if (!row) return reply(id,false,weak);
    const check=buildMatcher([asReference(row,id)])(scene).find(h=>h.id===id);
    if (!check || check.inliers<24 || Math.hypot(check.x-.5,check.y-.5)>.025) return reply(id,false,weak);
    // The RGBA view belongs to OpenCV; all operations reading pixels happen
    // before yielding so the caller can immediately release the frame.
    await loaded;
    let rows=slots.get(id).concat(row).slice(-2);
    let persistent=false;
    try { if (db) { rows=await accessSlot(db,id,row); persistent=true; } } catch { /* keep in memory */ }
    slots.set(id,rows); rebuild();
    return reply(id,true,persistent ? 'Ракурс сохранён на этом устройстве.' : 'Ракурс запомнен до выключения камеры. Хранилище браузера недоступно.');
  }
  return {process(scene, publicHits, learnId, rgba) {
    return learnId ? learn(scene,publicHits,learnId,rgba) : {anchors:merge(publicHits,hitsFor(scene,rgba))};
  }};
}
