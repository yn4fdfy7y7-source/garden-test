// A camera pose is fitted to permanent surfaces with positions measured on the plan.
// The model's origin is the southwest corner of the office, in metres above its floor.
import { solvePose, hullCoverage } from '../orb-solver.js?v=office2';

const center = [2, 3, 1.25];
const decode = str => Uint8Array.from(atob(str), c=>c.charCodeAt(0));

function project(point, pose, scene) {
  const {R,t,f}=pose, [x,y,z]=point;
  const depth=R[6]*x+R[7]*y+R[8]*z+t[2];
  if (depth<.15) return null;
  return {
    x:f*(R[0]*x+R[1]*y+R[2]*z+t[0])/depth+(scene.w-1)/2,
    y:f*(R[3]*x+R[4]*y+R[5]*z+t[1])/depth+(scene.h-1)/2
  };
}

function support(pose, frame, pairs, scene) {
  const [x,y,z]=pose.C.map((v,i)=>v+center[i]);
  if (x<-.12 || x>4.12 || y<-.12 || y>6.07 || z<.55 || z>2.18) return null;
  const cells=new Set(), seen=new Set(), points=[], surfaces=new Map(), errors=[];
  for (const {q,p} of pairs) {
    const ref=frame.points[p], at=project(ref,pose,scene), point=scene.xy[q];
    if (!at) continue;
    const err=Math.hypot(at.x-point.x,at.y-point.y);
    if (err>4.2) continue;
    const key=Math.round(point.x/6)+','+Math.round(point.y/6);
    if (seen.has(key)) continue;
    seen.add(key); errors.push(err); points.push({point,ref});
    cells.add(Math.floor(point.x/scene.w*4)+4*Math.floor(point.y/scene.h*4));
    const face=frame.faces[p]; surfaces.set(face,1+(surfaces.get(face)||0));
  }
  const counts=[...surfaces.values()].sort((a,b)=>b-a);
  if (points.length<19 || cells.size<4 || (counts[1]||0)<4 || points.length<.37*pairs.length) return null;
  if (hullCoverage(points.map(p=>p.point),scene.w,scene.h)<.043) return null;
  errors.sort((a,b)=>a-b);
  const err=errors[errors.length>>1];
  if (err>2.8) return null;
  return {pose,points,score:points.length/(1+.12*err),err};
}

// Both virtual signs are on the green panels. A local paint sample lets an
// occluding person, a door leaf or a desk hide a geometrically projected sign.
function onPanel(rgba,scene,p) {
  let good=0,valid=0;
  const d=Math.round(.004*Math.max(scene.w,scene.h));
  for (const dx of [-d,0,d]) for (const dy of [-d,0,d]) {
    const x=Math.round(p.x)+dx, y=Math.round(p.y)+dy;
    if (x<0 || x>=scene.w || y<0 || y>=scene.h) continue;
    const i=4*(y*scene.w+x),r=rgba[i],g=rgba[i+1],b=rgba[i+2];
    valid++;
    if (g>1.04*r && g>1.055*b) good++;
  }
  return valid>=6 && good>=.66*valid;
}

export function createRoomPoseMatcher(cv, model, kernel) {
  const frames=[];
  let n=0;
  for (const entry of model.frames) {
    const coords=new Int16Array(decode(entry.xyz).buffer);
    const desc=decode(entry.descriptors), xyz=Float32Array.from(coords,(v,i)=>v/1000-center[i%3]);
    const points=[], faces=[];
    for (let i=0;i<xyz.length;i+=3) {
      const x=coords[i]/1000,y=coords[i+1]/1000,z=coords[i+2]/1000;
      points.push(xyz.subarray(i,i+3));
      const dist=[Math.abs(x),Math.abs(y),Math.abs(4-x),Math.abs(5.945-y),Math.abs(z),Math.abs(2.5-z),Math.abs(3.43-x),Math.abs(.84-z),Math.abs(1.925-y)];
      faces.push(dist.indexOf(Math.min(...dist)));
    }
    frames.push({xyz,desc,points,faces,offset:n}); n+=points.length;
  }
  const bank=new Uint8Array(32*n);
  for (const frame of frames) bank.set(frame.desc,32*frame.offset);
  const combined={xyz:new Float32Array(3*n),points:frames.flatMap(f=>f.points),faces:frames.flatMap(f=>f.faces)};
  for (const frame of frames) combined.xyz.set(frame.xyz,3*frame.offset);
  const anchors=Object.entries(model.anchors).map(([id,a])=>[id,a.map((v,i)=>v-center[i])]);
  // An individual wall may identify a label without locating the phone.
  // For a location, require support on different surfaces, then reject
  // competing poses that imply noticeably different viewpoints.
  return function locate(scene,rgba,report,stats) {
    if (scene.xy.length<19 || scene.descriptors?.length!==scene.xy.length*32) return [];
    const heap=new Uint8Array(kernel.memory.buffer), out=bank.length+scene.descriptors.length;
    if (out+12*n>heap.length) return [];
    heap.set(bank,0);heap.set(scene.descriptors,bank.length);
    kernel.matchTwo(0,n,bank.length,scene.xy.length,out);
    const pairs=new Uint32Array(heap.buffer,out,3*n);
    const proposals=[], joined=new Map(), extra=new Map();
    for (const frame of frames) {
      const best=new Map();
      for (let p=0;p<frame.points.length;p++) {
        const k=3*(frame.offset+p),q=pairs[k],d=pairs[k+1],d2=pairs[k+2];
        if (d>57 || d>=.75*d2) {
          if (report && d<=62 && d<.80*d2 && (!extra.has(q) || extra.get(q).d>d))
            extra.set(q,{q,p:p+frame.offset,d});
          continue;
        }
        if (!best.has(q) || best.get(q).d>d) best.set(q,{p,q,d});
      }
      if (best.size>=19) proposals.push({frame,pairs:[...best.values()]});
      if (report) for (const {q,p,d} of best.values()) {
        const old=joined.get(q);
        if (!old || old.d>d) joined.set(q,{q,p:p+frame.offset,d});
      }
    }
    proposals.sort((a,b)=>b.pairs.length-a.pairs.length);
    // Broaden the candidate search only if there are too few matches to
    // solve for pose. All multi-surface and reprojection checks still apply.
    if (report && joined.size<19) {
      for (const [q,pair] of extra) if (!joined.has(q)) joined.set(q,pair);
    }
    if (stats) stats.pairs=joined.size;
    const fits=[],edge=Math.max(scene.w,scene.h);
    const search=proposals.slice(0,2);
    if (joined.size>=19 && joined.size>(proposals[0]?.pairs.length||0)+3) {
      search.push({frame:combined,pairs:[...joined.values()]});
    }
    // Mobile cameras use different crops. A single coarse focal guess can
    // move the projection by tens of pixels at the sides of the room.
    const ratios=report ? [.405,.48,.55,.60,.65,.69,.72,.75,.79,.83,.87,.9,.95,1,1.05,1.1] : [.405,.55,.72,.9,1.1];
    function tryFrame(frame,pairs) {
      for (const ratio of ratios) {
        const pose=solvePose(cv,pairs,frame.xyz,scene,ratio*edge,false,null,180);
        const fit=pose && support(pose,frame,pairs,scene);
        if (fit) {
          if (report) fit.score=fit.points.length/(1+.40*fit.err);
          fits.push(fit);
        }
      }
    }
    for (const {frame,pairs} of search) tryFrame(frame,pairs);
    // Busy scenes can swamp a consistent group with weak matches. Retry
    // only a failed fit, retaining the same independent geometric checks.
    if (report && !fits.length) {
      for (const {frame,pairs} of search) {
        if (pairs.length<=40) continue;
        const strongest=pairs.slice().sort((a,b)=>a.d-b.d).slice(0,40);
        if (strongest.filter(p=>p.d<49).length<12) continue;
        tryFrame(frame,strongest);
      }
    }
    if (!fits.length) return [];
    if (stats) stats.fits=fits.length;
    fits.sort((a,b)=>b.score-a.score);
    const best=fits[0], hits=[];
    if (report) {
      const {C,R}=best.pose;
      const [x,y,z]=C.map((v,i)=>v+center[i]);
      const bearing=Math.atan2(R[6],R[7]);
      const ambiguous=fits.some(({pose,score})=>score>=.87*best.score &&
        (Math.hypot(...C.map((v,i)=>v-pose.C[i]))>.48 ||
         Math.cos(Math.atan2(pose.R[6],pose.R[7])-bearing)<.966));
      if (!ambiguous && x>=0 && x<=4 && y>=0 && y<=5.945 && Math.hypot(R[6],R[7])>.35)
        report({x,y,z,bearing:bearing*180/Math.PI,inliers:best.points.length});
    }
    for (const [id,a] of anchors) {
      const at=project(a,best.pose,scene);
      if (!at || at.x<0 || at.y<0 || at.x>=scene.w || at.y>=scene.h || !onPanel(rgba,scene,at)) continue;
      // Require local support on the wall or a permanent fixture next to it.
      const neighbors=best.points.filter(({ref,point})=>Math.abs(ref[0]-a[0])<.7 &&
        Math.hypot(ref[1]-a[1],ref[2]-a[2])<2.7 && Math.hypot(point.x-at.x,point.y-at.y)<.44*edge);
      if (neighbors.length<4) continue;
      // Planar and repeated geometry can produce ambiguous focal-length fits.
      if (fits.some(fit=>{
        if (fit.score<.87*best.score) return false;
        const alt=project(a,fit.pose,scene);
        return !alt || Math.hypot(alt.x-at.x,alt.y-at.y)>.065*edge;
      })) continue;
      hits.push({id,x:at.x/scene.w,y:at.y/scene.h,inliers:best.points.length,distanceM:null});
    }
    return hits;
  };
}
