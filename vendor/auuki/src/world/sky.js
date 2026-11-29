// CATHILL World: renderer, scene, camera, fog, sky dome and lights.

import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { SUN_DIR, srgb } from './util.js';

export function createStage(root) {
    root.innerHTML = '';
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    const pixelRatio = Math.min(devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(pixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.7;
    root.append(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(55, 1, 0.3, 40000);
    const FOG = srgb(0xb9cbdc);
    scene.fog = new THREE.Fog(FOG, 1200, 14000);
    scene.background = FOG;

    const sky = new Sky(); sky.scale.setScalar(36000);
    sky.material.uniforms.turbidity.value = 5.5; sky.material.uniforms.rayleigh.value = 1.4;
    sky.material.uniforms.mieCoefficient.value = 0.004; sky.material.uniforms.mieDirectionalG.value = 0.82;
    sky.material.uniforms.sunPosition.value.copy(SUN_DIR);
    scene.add(sky);

    scene.add(new THREE.HemisphereLight(srgb(0xd6e6ff), srgb(0x56603c), 1.7));
    // the sun follows the rider each frame, so a tight 120 m shadow frustum stays sharp
    const sun = new THREE.DirectionalLight(srgb(0xfff0dc), 2.3);
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 50, far: 900 });
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.04;
    scene.add(sun, sun.target);

    return { renderer, scene, camera, sky, sun, pixelRatio };
}
