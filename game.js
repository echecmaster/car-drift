import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/* =========================================================================
   DRIFT ZONE — bac à sable de conduite arcade
   -------------------------------------------------------------------------
   Modèles de voiture : chargés depuis ./models/*.glb (tes propres fichiers).
   Si un .glb est vide/placeholder, une voiture de secours (fallback) est
   générée en primitives simples pour que le jeu reste jouable — dès que tu
   remplaces le fichier .glb par ton vrai modèle (MÊME NOM), il sera utilisé
   automatiquement, sans toucher au code.

   Physique des tremplins / boosts : il n'y a AUCUNE collision physique
   (pas de mesh collider, pas de raycast contre la géométrie visuelle).
   La hauteur du sol sous la voiture est calculée par une fonction
   mathématique (heightAt). La voiture "épouse" donc la pente en continu,
   ce qui évite tout accroc ("pixel qui bloque").
   ========================================================================= */

// ----------------------------- Constantes ---------------------------------
const GRAVITY = -32;
const MAX_SPEED = 24;              // m/s en conduite normale (~86 km/h)
const SHIFT_MULT = 1.55;           // boost clavier (Shift) : plus faible que le boost au sol
const PAD_BOOST_SPEED = 46;        // boost au sol : nettement plus fort que Shift
const ACCEL = 20;
const ACCEL_SHIFT = 30;
const BRAKE_DECEL = 34;
const REVERSE_MAX = 9;
const NATURAL_DRAG = 9;
const TURN_RATE_BASE = 2.7;
const GRIP_NORMAL = 11;
const GRIP_DRIFT = 2.1;
const DRIFT_TURN_MULT = 1.55;
const RAMP_LAUNCH_MULT = 1.65;
const CAR_LENGTH = 4.2;

const carDefs = [
  { name: 'FAST 71',  file: 'models/ergoninane-fast-71.glb',                 color: 0xffcc00, yawOffset: 0 },
  { name: 'FAST 74',  file: 'models/ergoninane-fast-74.glb',                 color: 0x00e5ff, yawOffset: 0 },
  { name: 'POLICE 2064', file: 'models/arunangshubanerjee-police-car-2064.glb', color: 0x2b5bff, yawOffset: 0 },
];

// ----------------------------- Scène de base -------------------------------
const canvasHost = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
canvasHost.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fd0ff);
scene.fog = new THREE.Fog(0x9fd0ff, 60, 260);

const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 1000);
camera.position.set(0, 8, -12);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ----------------------------- Lumières ------------------------------------
const hemi = new THREE.HemisphereLight(0xbfe3ff, 0x2a2f22, 0.9);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff2d0, 2.0);
sun.position.set(60, 90, -40);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -90;
sun.shadow.camera.right = 90;
sun.shadow.camera.top = 90;
sun.shadow.camera.bottom = -90;
sun.shadow.camera.far = 260;
sun.shadow.bias = -0.0005;
scene.add(sun);
scene.add(sun.target);

// ----------------------------- Sol plat -------------------------------------
function buildGroundTexture() {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#3f8f4f';
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.lineWidth = 2;
  const step = size / 8;
  for (let i = 0; i <= 8; i++) {
    ctx.beginPath(); ctx.moveTo(i * step, 0); ctx.lineTo(i * step, size); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i * step); ctx.lineTo(size, i * step); ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(60, 60);
  tex.anisotropy = 8;
  return tex;
}

const groundGeo = new THREE.PlaneGeometry(2000, 2000, 1, 1);
const groundMat = new THREE.MeshStandardMaterial({ map: buildGroundTexture(), roughness: 1, metalness: 0 });
const ground = new THREE.Mesh(groundGeo, groundMat);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// Plan invisible utilisé uniquement pour le raycast de l'éditeur (placement)
const pickPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

// ----------------------------- Monde : tremplins & boosts -------------------
const worldGroup = new THREE.Group();
scene.add(worldGroup);

const ramps = [];   // { x, z, yaw, length, width, height, mesh }
const boosts = [];  // { x, z, radius, mesh, glow, wasInside }

function createRampGeometry(length, width, height) {
  // Prisme triangulaire : rampe qui monte de y=0 (z=0) à y=height (z=length)
  const hw = width / 2;
  const verts = [
    [-hw, 0, 0], [hw, 0, 0],       // 0,1 base avant (bas)
    [-hw, 0, length], [hw, 0, length], // 2,3 base arrière (bas, sous le sommet)
    [-hw, height, length], [hw, height, length], // 4,5 sommet
  ];
  const geo = new THREE.BufferGeometry();
  const idxVerts = [];
  const pushTri = (a, b, c) => { idxVerts.push(...verts[a], ...verts[b], ...verts[c]); };
  // dessus incliné
  pushTri(0, 2, 4); pushTri(0, 4, 5); pushTri(0, 5, 1);
  // dessous
  pushTri(0, 1, 2); pushTri(1, 3, 2);
  // arrière verticale (sous le sommet)
  pushTri(2, 3, 4); pushTri(3, 5, 4);
  // côté gauche
  pushTri(0, 4, 2);
  // côté droit
  pushTri(1, 3, 5);
  const arr = new Float32Array(idxVerts);
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  geo.computeVertexNormals();
  return geo;
}

function addRamp(x, z, yaw, length = 11, width = 5.5, height = 3.4) {
  const geo = createRampGeometry(length, width, height);
  const mat = new THREE.MeshStandardMaterial({ color: 0xd0483c, roughness: 0.75, metalness: 0.05 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.position.set(x, 0, z);
  mesh.rotation.y = yaw;
  worldGroup.add(mesh);

  // bandes jaunes de signalisation sur le dessus (posées à plat sur la pente)
  const stripeGeo = new THREE.PlaneGeometry(width * 0.9, 0.9);
  const stripeMat = new THREE.MeshStandardMaterial({ color: 0xffcc00, roughness: 0.6, side: THREE.DoubleSide });
  const slopeAngle = Math.atan2(height, length);
  for (let i = 1; i <= 3; i++) {
    const t = i / 4;
    const stripe = new THREE.Mesh(stripeGeo, stripeMat);
    stripe.rotation.x = Math.PI / 2 - slopeAngle;
    stripe.position.set(0, t * height + 0.03, t * length);
    mesh.add(stripe);
  }

  const ramp = { x, z, yaw, length, width, height, mesh };
  ramps.push(ramp);
  return ramp;
}

function addBoost(x, z, radius = 2.6, yaw = 0) {
  const group = new THREE.Group();
  group.position.set(x, 0.03, z);
  group.rotation.y = yaw;

  const padGeo = new THREE.CircleGeometry(radius, 28);
  const padMat = new THREE.MeshStandardMaterial({
    color: 0x00e5ff, emissive: 0x0099aa, emissiveIntensity: 0.9,
    roughness: 0.4, metalness: 0.2, transparent: true, opacity: 0.88,
  });
  const pad = new THREE.Mesh(padGeo, padMat);
  pad.rotation.x = -Math.PI / 2;
  pad.receiveShadow = true;
  group.add(pad);

  // chevrons indiquant la direction "générique" du boost
  const chevronShape = new THREE.Shape();
  chevronShape.moveTo(-0.6, 0); chevronShape.lineTo(0, 0.9); chevronShape.lineTo(0.6, 0);
  chevronShape.lineTo(0.25, 0); chevronShape.lineTo(0.25, -0.5); chevronShape.lineTo(-0.25, -0.5);
  chevronShape.lineTo(-0.25, 0); chevronShape.closePath();
  const chevGeo = new THREE.ShapeGeometry(chevronShape);
  const chevMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 });
  for (let i = -1; i <= 1; i++) {
    const chev = new THREE.Mesh(chevGeo, chevMat);
    chev.rotation.x = -Math.PI / 2;
    chev.position.set(0, 0.02, i * radius * 0.55);
    chev.scale.setScalar(radius * 0.32);
    group.add(chev);
  }

  worldGroup.add(group);
  const boost = { x, z, radius, mesh: group, glow: pad, wasInside: false, t: Math.random() * 10 };
  boosts.push(boost);
  return boost;
}

// Terrain de démonstration (modifiable / effaçable via l'éditeur)
addRamp(0, 22, 0);
addRamp(30, -10, Math.PI * 0.5);
addBoost(0, 8);
addBoost(0, 40);
addBoost(-18, -6);

// ----------------------------- Hauteur du sol (aucune collision) -----------
function heightAt(x, z) {
  let best = { height: 0, onRamp: false, rampYaw: 0, slope: 0, ramp: null, localZ: 0 };
  for (const r of ramps) {
    const dx = x - r.x, dz = z - r.z;
    const cos = Math.cos(-r.yaw), sin = Math.sin(-r.yaw);
    const localX = dx * cos - dz * sin;
    const localZ = dx * sin + dz * cos;
    if (localZ >= -0.15 && localZ <= r.length && Math.abs(localX) <= r.width / 2) {
      const clampedZ = Math.min(Math.max(localZ, 0), r.length);
      const h = (clampedZ / r.length) * r.height;
      if (h > best.height) {
        best = {
          height: h, onRamp: true, rampYaw: r.yaw,
          slope: Math.atan2(r.height, r.length), ramp: r, localZ,
        };
      }
    }
  }
  return best;
}

// ----------------------------- Voiture de secours (fallback) ---------------
function buildFallbackCar(color) {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.55 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x111417, roughness: 0.15, metalness: 0.2 });
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.9 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.55, 4.0), bodyMat);
  body.position.y = 0.55; body.castShadow = true;
  g.add(body);

  const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.45, 1.8), glassMat);
  cabin.position.set(0, 0.95, -0.2); cabin.castShadow = true;
  g.add(cabin);

  const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.36, 18);
  const wheelPositions = [[-0.95, 0.42, 1.3], [0.95, 0.42, 1.3], [-0.95, 0.42, -1.3], [0.95, 0.42, -1.3]];
  for (const [wx, wy, wz] of wheelPositions) {
    const wheel = new THREE.Mesh(wheelGeo, wheelMat);
    wheel.rotation.z = Math.PI / 2;
    wheel.position.set(wx, wy, wz);
    wheel.castShadow = true;
    g.add(wheel);
  }

  const noseMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.4 });
  const nose = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.12, 0.1), noseMat);
  nose.position.set(0, 0.55, 2.02);
  g.add(nose);

  g.userData.isFallback = true;
  return g;
}

function normalizeLoadedModel(root) {
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3(); box.getSize(size);
  const maxHoriz = Math.max(size.x, size.z, 0.001);
  const scale = CAR_LENGTH / maxHoriz;
  root.scale.setScalar(scale);

  const box2 = new THREE.Box3().setFromObject(root);
  const center = new THREE.Vector3(); box2.getCenter(center);
  root.position.x -= center.x;
  root.position.z -= center.z;
  root.position.y -= box2.min.y;

  root.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  return root;
}

function countMeshes(root) {
  let n = 0;
  root.traverse((o) => { if (o.isMesh) n++; });
  return n;
}

const gltfLoader = new GLTFLoader();
const modelCache = new Map();

function loadCarModel(index) {
  if (modelCache.has(index)) return Promise.resolve(modelCache.get(index).clone(true));
  const def = carDefs[index];
  return new Promise((resolve) => {
    gltfLoader.load(
      def.file,
      (gltf) => {
        const root = gltf.scene || gltf.scenes[0];
        if (!root || countMeshes(root) === 0) {
          console.warn(`[DRIFT ZONE] "${def.file}" ne contient pas de mesh (fichier placeholder). Voiture de secours utilisée pour "${def.name}". Remplace ce fichier par ton vrai .glb (même nom) pour voir le vrai modèle.`);
          const fb = buildFallbackCar(def.color);
          modelCache.set(index, fb);
          resolve(fb.clone(true));
          return;
        }
        normalizeLoadedModel(root);
        root.rotation.y += def.yawOffset;
        modelCache.set(index, root);
        resolve(root.clone(true));
      },
      undefined,
      (err) => {
        console.warn(`[DRIFT ZONE] Erreur de chargement pour "${def.file}" :`, err && err.message ? err.message : err, '— voiture de secours utilisée.');
        const fb = buildFallbackCar(def.color);
        modelCache.set(index, fb);
        resolve(fb.clone(true));
      }
    );
  });
}

// ----------------------------- Groupe voiture (physique) -------------------
const carYaw = new THREE.Group();   // position + orientation (yaw) de la voiture
const carPitch = new THREE.Group(); // inclinaison (tremplins)
carYaw.add(carPitch);
scene.add(carYaw);

let currentCarVisual = null;
let currentCarIndex = 0;

async function setCarVisual(index) {
  if (currentCarVisual) {
    carPitch.remove(currentCarVisual);
  }
  const model = await loadCarModel(index);
  currentCarVisual = model;
  carPitch.add(currentCarVisual);
  currentCarIndex = index;
}

// ----------------------------- État physique --------------------------------
const SPAWN = { x: 0, z: -6, yaw: 0 };
const car = {
  pos: new THREE.Vector3(SPAWN.x, 0, SPAWN.z),
  yaw: SPAWN.yaw,
  vel: new THREE.Vector3(0, 0, 0),
  forwardSpeed: 0,
  airborne: false,
  onRampLastFrame: false,
};

function resetCar() {
  car.pos.set(SPAWN.x, 0, SPAWN.z);
  car.yaw = SPAWN.yaw;
  car.vel.set(0, 0, 0);
  car.forwardSpeed = 0;
  car.airborne = false;
  car.onRampLastFrame = false;
  for (const b of boosts) b.wasInside = false;
  flashMessage('Voiture réinitialisée');
}

// ----------------------------- Entrées clavier ------------------------------
const keys = new Set();
window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  keys.add(k);
  if (k === 'r') resetCar();
});
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => keys.clear());

function isDown(...names) { return names.some((n) => keys.has(n)); }

// ----------------------------- HUD helpers ----------------------------------
const speedVal = document.getElementById('speed-val');
const speedBar = document.getElementById('speed-bar');
const boostFlash = document.getElementById('boost-flash');
const toastEl = document.getElementById('toast');
let toastTimeout = null;

function flashMessage(text) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toastEl.classList.remove('show'), 1200);
}
function triggerBoostFlash() {
  boostFlash.style.transition = 'none';
  boostFlash.style.opacity = '0.55';
  boostFlash.style.background = 'radial-gradient(circle, rgba(0,229,255,0.55) 0%, rgba(0,229,255,0) 70%)';
  requestAnimationFrame(() => {
    boostFlash.style.transition = 'opacity .5s ease';
    boostFlash.style.opacity = '0';
  });
}

// ----------------------------- Mise à jour physique -------------------------
function updateCar(dt) {
  dt = Math.min(dt, 1 / 30);
  const throttle = isDown('z', 'arrowup');
  const brake = isDown('s', 'arrowdown');
  const left = isDown('q', 'arrowleft');
  const right = isDown('d', 'arrowright');
  const shift = isDown('shift');
  const drift = isDown(' ');

  const maxSpeedNow = MAX_SPEED * (shift ? SHIFT_MULT : 1);
  const accelNow = shift ? ACCEL_SHIFT : ACCEL;

  // --- Accélération / freinage ---
  if (throttle && !brake) {
    car.forwardSpeed += accelNow * dt;
  } else if (brake && !throttle) {
    if (car.forwardSpeed > 0.3) {
      car.forwardSpeed -= BRAKE_DECEL * dt; // freinage
    } else {
      car.forwardSpeed -= accelNow * 0.7 * dt; // marche arrière
    }
  } else {
    // relâchement : friction naturelle vers 0
    const drag = NATURAL_DRAG * dt;
    if (car.forwardSpeed > 0) car.forwardSpeed = Math.max(0, car.forwardSpeed - drag);
    else car.forwardSpeed = Math.min(0, car.forwardSpeed + drag);
  }
  car.forwardSpeed = THREE.MathUtils.clamp(car.forwardSpeed, -REVERSE_MAX, maxSpeedNow);

  // --- Direction (yaw) ---
  const speedFactor = THREE.MathUtils.clamp(1 - Math.abs(car.forwardSpeed) / (MAX_SPEED * 2.2), 0.35, 1);
  let turnRate = TURN_RATE_BASE * speedFactor * (drift ? DRIFT_TURN_MULT : 1);
  const movingSign = car.forwardSpeed >= 0 ? 1 : -1;
  if (left) car.yaw += turnRate * dt * movingSign;
  if (right) car.yaw -= turnRate * dt * movingSign;

  // --- Vecteur vitesse (grip / drift) ---
  const headingX = Math.sin(car.yaw), headingZ = Math.cos(car.yaw);
  const desiredVelX = headingX * car.forwardSpeed;
  const desiredVelZ = headingZ * car.forwardSpeed;
  const grip = drift ? GRIP_DRIFT : GRIP_NORMAL;
  const gripFactor = 1 - Math.exp(-grip * dt);
  car.vel.x += (desiredVelX - car.vel.x) * gripFactor;
  car.vel.z += (desiredVelZ - car.vel.z) * gripFactor;

  // --- Déplacement horizontal ---
  car.pos.x += car.vel.x * dt;
  car.pos.z += car.vel.z * dt;

  // --- Sol / tremplins / gravité (sans collider — pure fonction de hauteur) ---
  const ground = heightAt(car.pos.x, car.pos.z);

  if (car.airborne) {
    car.vel.y += GRAVITY * dt;
    car.pos.y += car.vel.y * dt;
    if (car.pos.y <= ground.height) {
      car.pos.y = ground.height;
      car.vel.y = 0;
      car.airborne = false;
    }
  } else {
    // Détection de sortie de tremplin par le sommet -> décollage (trampoline)
    const wasHighOnRamp = car.onRampLastFrame && car.pos.y > 0.25;
    if (!ground.onRamp && wasHighOnRamp) {
      const horizSpeed = Math.hypot(car.vel.x, car.vel.z);
      if (horizSpeed > 3) {
        car.airborne = true;
        car.vel.y = horizSpeed * Math.sin(car.lastSlope || 0.3) * RAMP_LAUNCH_MULT;
        car.vel.x *= 1.08; car.vel.z *= 1.08;
      } else {
        car.pos.y = ground.height;
      }
    } else {
      car.pos.y = ground.height;
    }
  }
  car.onRampLastFrame = ground.onRamp;
  if (ground.onRamp) car.lastSlope = ground.slope;

  // --- Inclinaison visuelle sur tremplin ---
  let targetPitch = 0;
  if (ground.onRamp || car.airborne) {
    const rForwardX = Math.sin(ground.rampYaw), rForwardZ = Math.cos(ground.rampYaw);
    const align = headingX * rForwardX + headingZ * rForwardZ;
    targetPitch = ground.slope * align;
  }
  carPitch.rotation.x += (targetPitch - carPitch.rotation.x) * Math.min(1, 10 * dt);

  // --- Boost pads (déclenchement à l'entrée, plus fort que Shift) ---
  for (const b of boosts) {
    const d = Math.hypot(car.pos.x - b.x, car.pos.z - b.z);
    const inside = d <= b.radius;
    if (inside && !b.wasInside && car.forwardSpeed >= -0.5) {
      car.forwardSpeed = Math.max(car.forwardSpeed, PAD_BOOST_SPEED);
      triggerBoostFlash();
    }
    b.wasInside = inside;
  }

  // --- Application transform ---
  carYaw.position.copy(car.pos);
  carYaw.rotation.y = car.yaw;
}

// ----------------------------- Caméra suiveuse ------------------------------
const camOffset = new THREE.Vector3(0, 4.4, -8.2);
const camLookOffset = new THREE.Vector3(0, 1.1, 4);
const desiredCamPos = new THREE.Vector3();
const desiredLook = new THREE.Vector3();

function updateCamera(dt) {
  const rotated = camOffset.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), car.yaw);
  desiredCamPos.copy(car.pos).add(rotated);
  const lookRotated = camLookOffset.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), car.yaw);
  desiredLook.copy(car.pos).add(lookRotated);

  const t = 1 - Math.pow(0.0006, dt);
  camera.position.lerp(desiredCamPos, t);
  camera.lookAt(desiredLook);
}

// ----------------------------- Éditeur (placement) --------------------------
let editMode = 'drive';
let placementYaw = 0;
const raycaster = new THREE.Raycaster();
const mouseNDC = new THREE.Vector2();
let ghostMesh = null;

function setGhost() {
  if (ghostMesh) { worldGroup.remove(ghostMesh); ghostMesh = null; }
  if (editMode === 'ramp') {
    const geo = createRampGeometry(11, 5.5, 3.4);
    const mat = new THREE.MeshStandardMaterial({ color: 0xd0483c, transparent: true, opacity: 0.45 });
    ghostMesh = new THREE.Mesh(geo, mat);
    worldGroup.add(ghostMesh);
  } else if (editMode === 'boost') {
    const geo = new THREE.CircleGeometry(2.6, 28);
    const mat = new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.35 });
    ghostMesh = new THREE.Mesh(geo, mat);
    ghostMesh.rotation.x = -Math.PI / 2;
    worldGroup.add(ghostMesh);
  }
}

function screenToGround(clientX, clientY) {
  mouseNDC.x = (clientX / window.innerWidth) * 2 - 1;
  mouseNDC.y = -(clientY / window.innerHeight) * 2 + 1;
  raycaster.setFromCamera(mouseNDC, camera);
  const point = new THREE.Vector3();
  const hit = raycaster.ray.intersectPlane(pickPlane, point);
  return hit ? point : null;
}

window.addEventListener('mousemove', (e) => {
  if (editMode === 'drive' || editMode === 'delete') return;
  const p = screenToGround(e.clientX, e.clientY);
  if (!p || !ghostMesh) return;
  ghostMesh.position.set(p.x, editMode === 'ramp' ? 0 : 0.05, p.z);
  ghostMesh.rotation.y = placementYaw;
});

window.addEventListener('wheel', (e) => {
  if (editMode === 'drive' || editMode === 'delete') return;
  placementYaw += e.deltaY * 0.002;
});

renderer.domElement.addEventListener('click', (e) => {
  if (editMode === 'drive') return;
  const p = screenToGround(e.clientX, e.clientY);
  if (!p) return;

  if (editMode === 'ramp') {
    addRamp(p.x, p.z, placementYaw);
  } else if (editMode === 'boost') {
    addBoost(p.x, p.z, 2.6, placementYaw);
  } else if (editMode === 'delete') {
    const targets = [...ramps.map((r) => r.mesh), ...boosts.map((b) => b.mesh)];
    raycaster.setFromCamera(mouseNDC, camera);
    const hits = raycaster.intersectObjects(targets, true);
    if (hits.length) {
      let obj = hits[0].object;
      while (obj.parent && obj.parent !== worldGroup) obj = obj.parent;
      const ri = ramps.findIndex((r) => r.mesh === obj);
      if (ri >= 0) { worldGroup.remove(obj); ramps.splice(ri, 1); return; }
      const bi = boosts.findIndex((b) => b.mesh === obj);
      if (bi >= 0) { worldGroup.remove(obj); boosts.splice(bi, 1); }
    }
  }
});

// ----------------------------- UI wiring ------------------------------------
document.querySelectorAll('.tool-btn[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-btn[data-mode]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    editMode = btn.dataset.mode;
    setGhost();
    document.getElementById('mode-sub').textContent =
      editMode === 'drive' ? '' :
      editMode === 'ramp' ? '· Pose de tremplin' :
      editMode === 'boost' ? '· Pose de boost' : '· Suppression';
    document.getElementById('mode-label').textContent =
      editMode === 'drive' ? 'CONDUITE' : 'ÉDITION';
    document.getElementById('edit-hint').classList.toggle('show', editMode === 'ramp' || editMode === 'boost');
  });
});

document.getElementById('clear-btn').addEventListener('click', () => {
  for (const r of ramps) worldGroup.remove(r.mesh);
  for (const b of boosts) worldGroup.remove(b.mesh);
  ramps.length = 0; boosts.length = 0;
});

document.querySelectorAll('.car-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('.car-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    await setCarVisual(parseInt(btn.dataset.car, 10));
  });
});

document.getElementById('help-toggle').addEventListener('click', () => {
  document.getElementById('help-panel').classList.toggle('show');
});

// ----------------------------- Boucle principale ----------------------------
const clock = new THREE.Clock();

function animateGlow(dt) {
  for (const b of boosts) {
    b.t += dt;
    const pulse = 0.75 + Math.sin(b.t * 4) * 0.25;
    b.glow.material.emissiveIntensity = pulse;
  }
}

function updateHud() {
  const kmh = Math.round(Math.abs(car.forwardSpeed) * 3.6);
  speedVal.textContent = kmh;
  const pct = THREE.MathUtils.clamp((Math.abs(car.forwardSpeed) / (MAX_SPEED * SHIFT_MULT)) * 100, 0, 100);
  speedBar.style.width = pct + '%';
}

function tick() {
  const dt = clock.getDelta();
  updateCar(dt);
  updateCamera(dt);
  animateGlow(dt);
  updateHud();

  sun.target.position.copy(car.pos);
  sun.position.copy(car.pos).add(new THREE.Vector3(60, 90, -40));

  renderer.render(scene, camera);
  requestAnimationFrame(tick);
}

// ----------------------------- Démarrage -------------------------------------
async function boot() {
  await setCarVisual(0);
  const loadingEl = document.getElementById('loading');
  loadingEl.style.opacity = '0';
  setTimeout(() => { loadingEl.style.display = 'none'; }, 450);
  tick();
}

boot();
