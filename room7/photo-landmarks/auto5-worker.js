// The camera owner sends one RGBA frame at a time. Each hit is supported by
// matches to fixed features on the same wall as the corresponding label.
let detector;
let match;
let matchRoom;
let onsite;
let trackPosition=false;

async function initialize(room) {
  if (room !== 'r11' && room !== 'r6') throw new Error('Для помещения нет карты ориентиров.');
  const [bank, wasm, {createSurfaceMatcher}] = await Promise.all([
    fetch(room + (room==='r11' ? '.json?v=office2' : '.json')).then(response => {
      if (!response.ok) throw new Error('Не удалось загрузить ориентиры помещения.');
      return response.json();
    }),
    fetch('../vendor/hamming.wasm').then(response => {
      if (!response.ok) throw new Error('Не удалось загрузить модуль сопоставления.');
      return response.arrayBuffer();
    }),
    import('../surface-match.js?v=wall1')
  ]);
  if (!self.cv) importScripts('../vendor/opencv.js');
  if (!self.cv.Mat) await new Promise(resolve => self.cv.then(() => resolve()));
  const {instance} = await WebAssembly.instantiate(wasm);
  detector?.delete();
  detector = new cv.ORB();
  detector.setMaxFeatures(550);
  detector.setFastThreshold(5);
  match = createSurfaceMatcher(cv, bank, instance.exports, 0);
  matchRoom=null;
  if (room==='r11') {
    try {
      const [module,geometry]=await Promise.all([
        import('./auto5-pose.js?v=auto5c'),
        fetch('r11-metric.json?v=office2').then(response=>{
          if (!response.ok) throw new Error('Не удалось загрузить геометрию кабинета.');
          return response.json();
        })
      ]);
      matchRoom=module.createRoomPoseMatcher(cv,geometry,instance.exports);
    } catch { /* Other photo references can still recognize the wall. */ }
  }
  onsite=null;
  if (room==='r11') {
    try {
      const {createOnsiteLandmarks}=await import('./onsite.js?v=office2');
      onsite=createOnsiteLandmarks(refs=>createSurfaceMatcher(cv,refs,instance.exports,0));
    } catch { /* The built-in room references remain available. */ }
  }
}

function recognize(width, height, buffer, learnId) {
  if (!match) throw new Error('Карта ориентиров ещё не готова.');
  const source = cv.matFromArray(height, width, cv.CV_8UC4, new Uint8Array(buffer));
  const gray = new cv.Mat();
  const points = new cv.KeyPointVector();
  const descriptors = new cv.Mat();
  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    // Give each portion of a wall its own feature budget. A full-frame ORB
    // otherwise spends most of it on furniture. Borders supply pixel context
    // for descriptors, but each candidate center belongs to just one tile.
    const nx = width >= height ? 3 : 2;
    const ny = width >= height ? 2 : 3;
    const xy = [], parts = [];
    for (let row = 0; row < ny; row++) {
      for (let col = 0; col < nx; col++) {
        const x0 = Math.floor(width * col / nx), x1 = Math.floor(width * (col+1) / nx);
        const y0 = Math.floor(height * row / ny), y1 = Math.floor(height * (row+1) / ny);
        const left = Math.max(0, x0-70), top = Math.max(0, y0-70);
        const right = Math.min(width, x1+70), bottom = Math.min(height, y1+70);
        const tile = gray.roi(new cv.Rect(left, top, right-left, bottom-top));
        const mask = cv.Mat.zeros(tile.rows, tile.cols, cv.CV_8UC1);
        try {
          cv.rectangle(mask, new cv.Point(x0-left, y0-top), new cv.Point(x1-left-1, y1-top-1), new cv.Scalar(255), -1);
          detector.detectAndCompute(tile, mask, points, descriptors);
          for (let i=0; i<points.size(); i++) {
            const p=points.get(i).pt;
            xy.push({x:p.x+left, y:p.y+top});
          }
          parts.push(descriptors.data.slice());
        } finally {
          mask.delete(); tile.delete();
        }
      }
    }
    const packed = new Uint8Array(xy.length*32);
    let offset = 0;
    for (const part of parts) { packed.set(part,offset); offset+=part.length; }
    const scene={w:width,h:height,xy,descriptors:packed};
    const hits=match(scene);
    if (learnId) {
      if (!onsite) return {anchors:[],learn:{id:learnId,ok:false,message:'Сохранение ракурса недоступно. Обновите страницу и попробуйте ещё раз.'}};
      const confirmed=hits.length || !matchRoom ? hits : matchRoom(scene,source.data);
      return onsite.process(scene,confirmed,learnId,source.data);
    }
    const result=onsite ? onsite.process(scene,hits,null,source.data) : {anchors:hits};
    if (trackPosition) result.stats={features:xy.length,pairs:0,fits:0};
    if (matchRoom && (trackPosition || !result.anchors.length)) {
      const report=trackPosition ? pose=>{result.pose=pose;} : undefined;
      const projected=matchRoom(scene,source.data,report,result.stats);
      if (!result.anchors.length) result.anchors=projected;
    }
    return result;
  } finally {
    descriptors.delete(); points.delete(); gray.delete(); source.delete();
  }
}

self.onmessage = async ({data}) => {
  try {
    if (data.type === 'init') {
      trackPosition=data.trackPosition===true && data.room==='r11';
      await initialize(data.room);
      self.postMessage({type:'ready',metric:!!matchRoom});
    } else if (data.type === 'frame') {
      self.postMessage({type:'result', ...await recognize(data.width,data.height,data.buffer,data.learnId)});
    }
  } catch (error) {
    self.postMessage({type: 'error', message: error?.message || 'Не удалось распознать ориентир.'});
  }
};
