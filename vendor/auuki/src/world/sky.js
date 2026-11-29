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

// Seconds since load, shared by every animated material (water ripples, cloud drift). The sky dome
// updates it in its onBeforeRender, so it ticks exactly once per rendered frame.
export const WORLD_TIME = { value: 0 };

// Fair-weather cumulus painted into the sky shader: fbm value noise on a plane ~2 km up,
// thresholded into soft puffs, lit on the sun side with grey bases, drifting slowly. No extra draw.
const CLOUD_GLSL = `
uniform float uCloudTime;
float cHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float cNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(cHash(i), cHash(i + vec2(1.0, 0.0)), f.x), mix(cHash(i + vec2(0.0, 1.0)), cHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float cFbm(vec2 p) { float s = 0.0, a = 0.5; for (int k = 0; k < CLOUD_OCT; k++) { s += a * cNoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
float cDet(vec2 p) { float s = 0.0, a = 0.5; for (int k = 0; k < CLOUD_DET; k++) { s += a * cNoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s + a; }
`;
function addClouds(sky) {
    const m = sky.material;
    m.uniforms.uCloudTime = WORLD_TIME;
    m.fragmentShader = m.fragmentShader
        .replace('varying vec3 vWorldPosition;', 'varying vec3 vWorldPosition;\n' + CLOUD_GLSL)
        .replace('gl_FragColor = vec4( retColor, 1.0 );', `
            if (direction.y > 0.02) {
                vec2 cp = direction.xz / (direction.y + 0.12) * 1.6 + vec2(uCloudTime * 0.004, uCloudTime * 0.0015);
                float shape = cFbm(cp) + 0.35 * cDet(cp * 3.1 + 5.0) - 0.68;     // scattered puffs, roughly a fifth of the sky
                float cov = smoothstep(0.0, 0.22, shape) * smoothstep(0.02, 0.18, direction.y);
                float thick = smoothstep(0.0, 0.5, shape);
                float sunSide = 0.5 + 0.5 * dot(normalize(direction.xz + 1e-4), normalize(vSunDirection.xz + 1e-4));
                vec3 lit = vec3(1.0, 0.98, 0.95) * (0.95 + 0.25 * sunSide);
                vec3 base = vec3(0.66, 0.70, 0.78);
                vec3 cloud = mix(lit, base, thick * (0.75 - 0.35 * sunSide));
                // clouds a touch brighter than the sky behind them, whatever its brightness
                retColor = mix(retColor, cloud * (dot(retColor, vec3(0.3, 0.55, 0.15)) * 1.3 + 0.08), cov * 0.95);
            }
            gl_FragColor = vec4( retColor, 1.0 );`);
    sky.onBeforeRender = () => { WORLD_TIME.value = performance.now() / 1000; };
    // The dome sits at the far plane (Sky.js sets z = w): drawn after every opaque object, the depth
    // test leaves only uncovered pixels to run the scattering and cloud noise, not the whole screen.
    sky.renderOrder = 10;
    setSkyQuality(sky, 'high');
}

// Cloud noise per quality level: [base octaves, detail octaves]. The dropped octaves carry 1/32 of
// the amplitude or less, so High looks the same as the original 5 + 5.
const CLOUD_LEVELS = { high: [4, 2], medium: [3, 1], low: [3, 0] };
export function setSkyQuality(sky, level) {
    const [o, d] = CLOUD_LEVELS[level] || CLOUD_LEVELS.high, m = sky.material;
    if (m.defines?.CLOUD_OCT === o && m.defines?.CLOUD_DET === d) return;
    m.defines = { ...(m.defines || {}), CLOUD_OCT: o, CLOUD_DET: d }; m.needsUpdate = true;
}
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
    renderer.toneMappingExposure = 0.92;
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
    addClouds(sky);
    scene.add(sky);

    // sky fill from above, warm bounce from the ground; shaded slopes keep ~40 % of sunlit radiance
    scene.add(new THREE.HemisphereLight(srgb(0xd2e2ff), srgb(0x7f7a58), 2.3));
    // the sun follows the rider each frame, so a tight 120 m shadow frustum stays sharp
    const sun = new THREE.DirectionalLight(srgb(0xfff3e2), 2.9);
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 50, far: 900 });
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.04;
    scene.add(sun, sun.target);

    return { renderer, scene, camera, sky, sun, pixelRatio };
}
