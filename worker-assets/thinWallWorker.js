// Contrôle des parois fines (voir checkThinWalls dans src/hooks/useQuoteWizard.ts)
// exécuté hors du fil principal. Même algorithme et mêmes seuils que
// checkThinWallsMainThread (le repli) : un rayon par triangle, depuis son
// centre, vers l'intérieur ; une paroi est « fine » si la première face
// touchée est à moins de 0,4 mm réels, alignée (cos <= 60°) et à plus de
// 0,05 mm réels.
//
// Plusieurs workers peuvent tourner en parallèle : chacun reçoit une COPIE des
// positions (jamais l'original, qui sert aussi à Kiri et à l'aperçu), construit
// son BVH et ne teste que la plage de triangles [start, end). Il renvoie l'aire
// fine cumulée (mm²) ; le fil principal additionne et compare au seuil. Le
// worker s'arrête dès que SA part atteint le seuil global (le total ne peut
// que le dépasser : le booléen final est identique à l'ancien arrêt anticipé).
import * as THREE from "/vendor/three/three.module.min.js";
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from "/vendor/three-mesh-bvh/index.module.js";

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const REAL_THRESHOLD_MM = 0.4;
const MIN_HIT_NORMAL_ALIGNMENT = 0.5;

self.onmessage = (event) => {
  const { id, positions, scale, start, end, minThinAreaMm2 } = event.data;
  try {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const pos = geometry.attributes.position;
    geometry.computeBoundsTree();
    // DoubleSide : voir l'explication dans checkThinWallsMainThread.
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    const raycaster = new THREE.Raycaster();
    raycaster.firstHitOnly = true;
    const THRESHOLD_MM = REAL_THRESHOLD_MM / scale;
    const MIN_HIT_DISTANCE_MM = 0.05 / scale;
    const a = new THREE.Vector3(),
      b = new THREE.Vector3(),
      c = new THREE.Vector3(),
      centroid = new THREE.Vector3(),
      normal = new THREE.Vector3(),
      ab = new THREE.Vector3(),
      ac = new THREE.Vector3(),
      origin = new THREE.Vector3(),
      dir = new THREE.Vector3();
    let thinAreaMm2 = 0;
    for (let i = start; i < end; i++) {
      a.fromBufferAttribute(pos, i * 3);
      b.fromBufferAttribute(pos, i * 3 + 1);
      c.fromBufferAttribute(pos, i * 3 + 2);
      centroid.copy(a).add(b).add(c).divideScalar(3);
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      normal.crossVectors(ab, ac);
      const triArea = normal.length() / 2;
      normal.normalize();
      if (normal.lengthSq() < 1e-8) continue;
      origin.copy(centroid).addScaledVector(normal, -1e-3);
      dir.copy(normal).negate();
      raycaster.set(origin, dir);
      raycaster.near = 0;
      raycaster.far = THRESHOLD_MM;
      const hit = raycaster.intersectObject(mesh, false)[0];
      const aligned = hit?.face && hit.face.normal.dot(raycaster.ray.direction) >= MIN_HIT_NORMAL_ALIGNMENT;
      if (hit && hit.distance >= MIN_HIT_DISTANCE_MM && hit.distance < THRESHOLD_MM && aligned) {
        thinAreaMm2 += triArea * scale * scale;
        if (thinAreaMm2 >= minThinAreaMm2) break;
      }
    }
    geometry.disposeBoundsTree();
    geometry.dispose();
    mesh.material.dispose();
    self.postMessage({ id, thinAreaMm2 });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
