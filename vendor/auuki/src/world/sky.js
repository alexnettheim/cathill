// CATHILL World: renderer, scene, camera, aerial perspective, sky dome and lights.

import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { SUN_DIR, srgb } from './util.js';

// Aerial perspective for every built-in material: height-dependent haze (thicker in the valley,
// thinning with altitude, integrated analytically along the view ray) plus a thin uniform
// extinction, tinted warmer towards the sun. Replaces three's fog chunks before any material
// compiles; scene.fog (FogExp2) still supplies the horizon colour and an overall density scale.
const H_BASE = 700.0;     // m, valley floor altitude where the haze is densest
const H_SCALE = 650.0;    // m, haze scale height
let fogPatched = false;
function patchFog() {
    if (fogPatched) return; fogPatched = true;
    const S = SUN_DIR, C = THREE.ShaderChunk;
    C.fog_pars_vertex = `#ifdef USE_FOG\n\tvarying float vFogDepth;\n\tvarying vec3 vFogRay;\n#endif\n`;
    C.fog_vertex = `#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n\tvFogRay = transpose( mat3( viewMatrix ) ) * mvPosition.xyz;\n#endif\n`;
    C.fog_pars_fragment = `#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogRay;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
#endif
`;
    C.fog_fragment = `#ifdef USE_FOG
	{
		float fd = length( vFogRay );
		vec3 fdir = vFogRay / max( fd, 1e-3 );
		#ifdef FOG_EXP2
			float k = fogDensity;
		#else
			float k = 1.0 / max( fogFar, 1.0 );
		#endif
		float y0 = ( cameraPosition.y - ${H_BASE.toFixed(1)} ) / ${H_SCALE.toFixed(1)};
		float dy = vFogRay.y / ${H_SCALE.toFixed(1)};
		float hInt = exp( - max( y0, -1.0 ) ) * ( abs( dy ) > 1e-3 ? ( 1.0 - exp( - dy ) ) / dy : 1.0 );
		float optical = k * fd * ( 0.35 + 1.25 * hInt );
		float fogFactor = 1.0 - exp( - optical );
		float sunAmt = pow( max( dot( fdir, vec3( ${S.x.toFixed(4)}, ${S.y.toFixed(4)}, ${S.z.toFixed(4)} ) ), 0.0 ), 6.0 );
		vec3 fogC = fogColor * mix( vec3( 1.0 ), vec3( 1.10, 1.03, 0.90 ), sunAmt );
		gl_FragColor.rgb = mix( gl_FragColor.rgb, fogC, fogFactor );
	}
#endif
`;
}

export function createStage(root) {
    patchFog();
    root.innerHTML = '';
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    const pixelRatio = Math.min(devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(pixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.72;
    root.append(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(55, 1, 0.3, 40000);
    // fog colour ≈ the sky dome's rendered colour just above the horizon (fog is mixed after tone mapping)
    const FOG = new THREE.Color(0xb4c6d8);
    scene.fog = new THREE.FogExp2(FOG, 1 / 12000);
    scene.background = FOG;

    const sky = new Sky(); sky.scale.setScalar(36000);
    sky.material.uniforms.turbidity.value = 5.5; sky.material.uniforms.rayleigh.value = 1.4;
    sky.material.uniforms.mieCoefficient.value = 0.004; sky.material.uniforms.mieDirectionalG.value = 0.82;
    sky.material.uniforms.sunPosition.value.copy(SUN_DIR);
    scene.add(sky);

    // sky fill from above, warm bounce from the ground; shaded slopes keep ~40 % of sunlit radiance
    scene.add(new THREE.HemisphereLight(srgb(0xcfe0ff), srgb(0x6d6a4e), 1.85));
    // the sun follows the rider each frame, so a tight 120 m shadow frustum stays sharp
    const sun = new THREE.DirectionalLight(srgb(0xfff0dc), 2.4);
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 50, far: 900 });
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.04;
    scene.add(sun, sun.target);

    return { renderer, scene, camera, sky, sun, pixelRatio };
}
