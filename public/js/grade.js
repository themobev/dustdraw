// The look of the final image: one tone curve used by every material at every quality level, so colours are the
// same whether the frame is drawn straight to the screen or through the antialiased buffer (see quality.js).
// Contract: installGrade(renderer) — call once, before anything is drawn.
// It replaces three.js's (empty) CustomToneMapping shader function and selects it on the renderer.
import * as THREE from 'three';

export const TUNE = {
  EXPOSURE: 1.06,      // overall brightness
  SATURATION: 1.1,     // 1 = as lit; a little more makes the sky, bandanas and hay sing against the dust
  CONTRAST: 1.07,      // 1 = none; pivots on mid grey, in linear light
  SHOULDER: 0.74,      // brightness above which highlights are eased towards white instead of clipping
  DESATURATE: 0.2,     // how much the brightest highlights lose their colour (sun on pale boards, the lantern)
};

const f = (v) => v.toFixed(4);
export function installGrade(renderer) {
  const T = TUNE;
  THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
    'vec3 CustomToneMapping( vec3 color ) { return color; }',
    /* glsl */`vec3 CustomToneMapping( vec3 color ) {
      color *= toneMappingExposure;
      float l = dot( color, vec3( 0.2126, 0.7152, 0.0722 ) );
      color = max( mix( vec3( l ), color, ${f(T.SATURATION)} ), 0.0 );
      color = 0.18 * pow( color / 0.18, vec3( ${f(T.CONTRAST)} ) );
      float peak = max( color.r, max( color.g, color.b ) );
      if ( peak > ${f(T.SHOULDER)} ) {
        float d = 1.0 - ${f(T.SHOULDER)};
        float np = 1.0 - d * d / ( peak + d - ${f(T.SHOULDER)} );
        color *= np / peak;
        color = mix( color, vec3( np ), 1.0 - 1.0 / ( ${f(T.DESATURATE)} * ( peak - np ) + 1.0 ) );
      }
      return clamp( color, 0.0, 1.0 );
    }`);
  renderer.toneMapping = THREE.CustomToneMapping;
  renderer.toneMappingExposure = T.EXPOSURE;
}
