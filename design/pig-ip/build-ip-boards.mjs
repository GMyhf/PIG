import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ================== Shared Logo: chubby white pig-ball head (from ref v1) ==================
function pigLogoHead(id = 'pl') {
  return `<defs>
    <radialGradient id="${id}-w" cx="38%" cy="30%" r="70%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="100%" stop-color="#F0EEFA"/></radialGradient>
  </defs>
  <!-- Ears -->
  <path d="M 44 38 C 26 34, 24 10, 40 8 C 52 6, 60 18, 60 26 Z" fill="url(#${id}-w)" stroke="#23264C" stroke-width="5" stroke-linejoin="round"/>
  <path d="M 156 38 C 174 34, 176 10, 160 8 C 148 6, 140 18, 140 26 Z" fill="url(#${id}-w)" stroke="#23264C" stroke-width="5" stroke-linejoin="round"/>
  <ellipse cx="46" cy="22" rx="5.5" ry="7.5" transform="rotate(-24 46 22)" fill="#CFC7F2"/>
  <ellipse cx="154" cy="22" rx="5.5" ry="7.5" transform="rotate(24 154 22)" fill="#CFC7F2"/>
  <!-- Chubby head -->
  <path d="M 100 18 C 148 18, 174 42, 172 78 C 170 108, 140 120, 100 120 C 60 120, 30 108, 28 78 C 26 42, 52 18, 100 18 Z" fill="url(#${id}-w)" stroke="#23264C" stroke-width="5.5"/>
  <!-- Dark snout pill -->
  <rect x="74" y="62" width="52" height="34" rx="16" fill="#23264C"/>
  <ellipse cx="90" cy="79" rx="4.2" ry="8" fill="#F6F4FF"/>
  <ellipse cx="110" cy="79" rx="4.2" ry="8" fill="#F6F4FF"/>
  <!-- Pixel squares accent -->
  <rect x="168" y="18" width="10" height="10" fill="#9B7BFF"/>
  <rect x="182" y="30" width="8" height="8" fill="#7B62E8"/>`;
}

function pigLogoSVG(size = 80, id = 'pl') {
  return `<svg width="${size}" height="${size}" viewBox="0 0 200 128" style="overflow:visible" xmlns="http://www.w3.org/2000/svg">${pigLogoHead(id)}</svg>`;
}

// ================== Mecha cat-ear pig ball (ref v2 style) ==================
function mechaDefs(id) {
  return `<defs>
    <radialGradient id="mg-${id}" cx="36%" cy="28%" r="72%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="65%" stop-color="#F7F6FE"/><stop offset="100%" stop-color="#DFDDF5"/></radialGradient>
    <linearGradient id="mv-${id}" x1="0" y1="0" x2="0.3" y2="1"><stop offset="0%" stop-color="#181B3E"/><stop offset="60%" stop-color="#252A58"/><stop offset="100%" stop-color="#313771"/></linearGradient>
    <linearGradient id="msn-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFC7DF"/><stop offset="100%" stop-color="#F598C4"/></linearGradient>
    <filter id="mglow-${id}" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  </defs>`;
}

function visorEyes(state, id) {
  const glow = `filter="url(#mglow-${id})"`;
  if (state === 'happy') return `<path d="M66 84 Q76 72 86 84" stroke="#8AE8FF" stroke-width="5" fill="none" stroke-linecap="round" ${glow}/><path d="M114 84 Q124 72 134 84" stroke="#8AE8FF" stroke-width="5" fill="none" stroke-linecap="round" ${glow}/>`;
  if (state === 'sleep') return `<path d="M66 83 Q76 88 86 83" stroke="#8AE8FF" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M114 83 Q124 88 134 83" stroke="#8AE8FF" stroke-width="4" fill="none" stroke-linecap="round"/>`;
  if (state === 'love') {
    const heart = (x) => `<path d="M${x} 88 C${x-12} 80 ${x-10} 68 ${x} 74 C${x+10} 68 ${x+12} 80 ${x} 88 Z" fill="#FF8FC8" ${glow}/>`;
    return heart(76) + heart(124);
  }
  if (state === 'wonder') return `<ellipse cx="76" cy="81" rx="5" ry="8.5" fill="#8AE8FF" ${glow}/><ellipse cx="124" cy="81" rx="3.8" ry="6.5" fill="#8AE8FF" ${glow}/><text x="142" y="64" font-size="22" font-weight="800" fill="#B9A8FF">?</text>`;
  if (state === 'excited') return `<path d="M65 84 L76 75 L87 84" stroke="#8AE8FF" stroke-width="4.5" fill="none" stroke-linecap="round" stroke-linejoin="round" ${glow}/><path d="M113 84 L124 75 L135 84" stroke="#8AE8FF" stroke-width="4.5" fill="none" stroke-linecap="round" stroke-linejoin="round" ${glow}/>`;
  if (state === 'angry') return `<path d="M65 75 L85 80" stroke="#8AE8FF" stroke-width="4" stroke-linecap="round"/><path d="M135 75 L115 80" stroke="#8AE8FF" stroke-width="4" stroke-linecap="round"/><ellipse cx="76" cy="85" rx="4.5" ry="6" fill="#8AE8FF" ${glow}/><ellipse cx="124" cy="85" rx="4.5" ry="6" fill="#8AE8FF" ${glow}/>`;
  // normal round glowing eyes
  return `<ellipse cx="76" cy="82" rx="5.2" ry="8.5" fill="#8AE8FF" ${glow}/><ellipse cx="124" cy="82" rx="5.2" ry="8.5" fill="#8AE8FF" ${glow}/><circle cx="74.5" cy="78.5" r="1.8" fill="#FFFFFF"/><circle cx="122.5" cy="78.5" r="1.8" fill="#FFFFFF"/>`;
}

function mechaFront(id, state = 'normal', pose = 'stand') {
  const s = `mg-${id}`, v = `mv-${id}`;
  let arms = '';
  if (pose === 'hug-heart') {
    arms = `
      <ellipse cx="72" cy="154" rx="14" ry="10" transform="rotate(28 72 154)" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>
      <ellipse cx="128" cy="154" rx="14" ry="10" transform="rotate(-28 128 154)" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>`;
  } else if (pose === 'wave') {
    arms = `
      <ellipse cx="54" cy="152" rx="11" ry="16" transform="rotate(18 54 152)" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>
      <g transform="rotate(-38 146 140)"><ellipse cx="152" cy="132" rx="11" ry="17" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/></g>`;
  } else {
    arms = `<ellipse cx="53" cy="152" rx="11" ry="16" transform="rotate(16 53 152)" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>
            <ellipse cx="147" cy="152" rx="11" ry="16" transform="rotate(-16 147 152)" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>`;
  }

  return `<svg width="100%" height="100%" viewBox="0 0 200 212" xmlns="http://www.w3.org/2000/svg">
    ${mechaDefs(id)}
    <ellipse cx="100" cy="201" rx="48" ry="7" fill="rgba(50,40,100,0.12)"/>
    <!-- Curly tail -->
    <path d="M 146 166 C 166 160, 176 176, 163 183 C 153 188, 149 177, 157 174 C 162 172, 164 177, 160 178" stroke="#F39AC6" stroke-width="6" fill="none" stroke-linecap="round"/>
    <!-- Ears -->
    <path d="M 32 62 C 20 34, 26 12, 42 14 C 58 16, 68 32, 72 46 Z" fill="#F9FAFF" stroke="#B3B8DC" stroke-width="2.6" stroke-linejoin="round"/>
    <path d="M 38 55 C 30 35, 34 23, 43 24 C 52 25, 60 36, 62 46 Z" fill="#F7A8D0"/>
    <path d="M 168 62 C 180 34, 174 12, 158 14 C 142 16, 132 32, 128 46 Z" fill="#F9FAFF" stroke="#B3B8DC" stroke-width="2.6" stroke-linejoin="round"/>
    <path d="M 162 55 C 170 35, 166 23, 157 24 C 148 25, 140 36, 138 46 Z" fill="#F7A8D0"/>
    <!-- Headphones -->
    <ellipse cx="23" cy="95" rx="10" ry="18" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2.2"/>
    <ellipse cx="23" cy="95" rx="5.5" ry="11" fill="#C9C4FA" stroke="#8B80E8" stroke-width="2"/>
    <ellipse cx="177" cy="95" rx="10" ry="18" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2.2"/>
    <ellipse cx="177" cy="95" rx="5.5" ry="11" fill="#C9C4FA" stroke="#8B80E8" stroke-width="2"/>
    <!-- Legs -->
    <ellipse cx="71" cy="184" rx="18" ry="12" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>
    <path d="M 55 188 Q 71 195 87 188" stroke="#8B7FE8" stroke-width="3" fill="none" stroke-linecap="round"/>
    <ellipse cx="129" cy="184" rx="18" ry="12" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.2"/>
    <path d="M 113 188 Q 129 195 145 188" stroke="#8B7FE8" stroke-width="3" fill="none" stroke-linecap="round"/>
    <!-- Torso -->
    <path d="M 60 130 C 58 118, 142 118, 140 130 C 152 150, 147 182, 100 184 C 53 182, 48 150, 60 130 Z" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.4"/>
    <path d="M 74 136 Q 100 144 126 136" stroke="#DAD7F2" stroke-width="2" fill="none"/>
    <rect x="88" y="138" width="24" height="5" rx="2.5" fill="#8BE9FF"/>
    ${arms}
    ${pose === 'hug-heart' ? `<path d="M100 176 C76 160 82 138 100 149 C118 138 124 160 100 176 Z" fill="url(#msn-${id})" stroke="#E585B2" stroke-width="2"/>` : ''}
    <!-- Helmet dome -->
    <rect x="86" y="11" width="28" height="9" rx="4.5" fill="none" stroke="#B3B8DC" stroke-width="2.6"/>
    <ellipse cx="100" cy="78" rx="75" ry="63" fill="url(#${s})" stroke="#B5BADB" stroke-width="2.6"/>
    <path d="M 48 44 Q 88 20 136 36" stroke="rgba(255,255,255,0.9)" stroke-width="5" fill="none" stroke-linecap="round"/>
    <!-- Visor -->
    <path d="M 41 70 C 41 40, 159 40, 159 70 C 163 106, 135 121, 100 120 C 65 121, 37 106, 41 70 Z" fill="url(#${v})"/>
    <path d="M 55 55 Q 98 43 142 55" stroke="rgba(160,180,255,0.26)" stroke-width="4" fill="none" stroke-linecap="round"/>
    ${visorEyes(state, id)}
    <!-- Snout on visor bottom center -->
    <ellipse cx="100" cy="104" rx="15.5" ry="10.5" fill="url(#msn-${id})" stroke="#E588B3" stroke-width="1.5"/>
    <ellipse cx="94.5" cy="104" rx="2.2" ry="3.8" fill="#C45B87"/>
    <ellipse cx="105.5" cy="104" rx="2.2" ry="3.8" fill="#C45B87"/>
    <ellipse cx="68" cy="103" rx="5.5" ry="2.8" transform="rotate(12 68 103)" fill="#F48FBF" opacity="0.65"/>
    <ellipse cx="132" cy="103" rx="5.5" ry="2.8" transform="rotate(-12 132 103)" fill="#F48FBF" opacity="0.65"/>
  </svg>`;
}

function mechaSide(id) {
  return `<svg width="100%" height="100%" viewBox="0 0 200 212" xmlns="http://www.w3.org/2000/svg">
    ${mechaDefs(id)}
    <ellipse cx="100" cy="201" rx="46" ry="7" fill="rgba(50,40,100,0.12)"/>
    <!-- Far leg -->
    <ellipse cx="116" cy="183" rx="17" ry="11" fill="#DDD9F2" stroke="#A9AFd4" stroke-width="2"/>
    <!-- Backpack -->
    <rect x="44" y="130" width="30" height="44" rx="11" fill="#E6E4F8" stroke="#B0B5DA" stroke-width="2.2"/>
    <rect x="42" y="141" width="6" height="20" rx="3" fill="#A8A1F2"/>
    <!-- Tail curl -->
    <path d="M 46 166 C 28 162, 24 178, 35 182 C 44 185, 47 176, 40 175" stroke="#F39AC6" stroke-width="6" fill="none" stroke-linecap="round"/>
    <!-- Near leg -->
    <ellipse cx="82" cy="185" rx="18" ry="12" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.2"/>
    <path d="M 66 189 Q 82 196 98 189" stroke="#8B7FE8" stroke-width="3" fill="none" stroke-linecap="round"/>
    <!-- Torso -->
    <path d="M 66 128 C 64 118, 132 120, 134 134 C 142 156, 132 182, 98 183 C 66 182, 56 152, 66 128 Z" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.4"/>
    <path d="M 96 134 C 92 150 94 166 102 180" stroke="#D4D0F0" stroke-width="2" fill="none"/>
    <!-- Arm side -->
    <ellipse cx="102" cy="150" rx="12" ry="17" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2"/>
    <!-- Ear back -->
    <path d="M 86 44 C 78 20, 86 8, 98 12 C 110 16, 116 30, 118 40 Z" fill="#E4E2F6" stroke="#B3B8DC" stroke-width="2"/>
    <!-- Head -->
    <ellipse cx="102" cy="80" rx="68" ry="61" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.5"/>
    <!-- Near pink ear -->
    <path d="M 104 42 C 94 18, 102 8, 114 12 C 128 16, 138 32, 140 44 Z" fill="#F9FAFF" stroke="#B3B8DC" stroke-width="2.4"/>
    <path d="M 110 37 C 105 23, 110 18, 116 20 C 124 23, 129 32, 130 39 Z" fill="#F7A8D0"/>
    <!-- Top handle -->
    <rect x="76" y="18" width="24" height="9" rx="4" fill="none" stroke="#B3B8DC" stroke-width="2.4"/>
    <!-- Side visor profile (facing right) -->
    <path d="M 124 44 C 152 46, 170 62, 168 86 C 166 106, 150 116, 126 114 Z" fill="url(#mv-${id})"/>
    <ellipse cx="149" cy="80" rx="4" ry="8" fill="#8AE8FF" filter="url(#mglow-${id})"/>
    <!-- Snout side peek -->
    <ellipse cx="169" cy="99" rx="7" ry="10" fill="url(#msn-${id})" stroke="#E588B3" stroke-width="1.5"/>
    <!-- Big round side earcup (signature detail from ref v2) -->
    <circle cx="96" cy="88" r="24" fill="#F2F1FC" stroke="#B3B8DC" stroke-width="2.4"/>
    <circle cx="96" cy="88" r="16" fill="#C9C4FA" stroke="#8B80E8" stroke-width="2.2"/>
    <circle cx="96" cy="88" r="9" fill="#F7F6FF" stroke="#A8A0F2" stroke-width="1.8"/>
    <!-- Neck seam & bottom details -->
    <path d="M 52 114 Q 88 134 134 120" stroke="#D4D0F0" stroke-width="2" fill="none"/>
  </svg>`;
}

function mechaBack(id) {
  return `<svg width="100%" height="100%" viewBox="0 0 200 212" xmlns="http://www.w3.org/2000/svg">
    ${mechaDefs(id)}
    <ellipse cx="100" cy="201" rx="48" ry="7" fill="rgba(50,40,100,0.12)"/>
    <ellipse cx="22" cy="95" rx="7" ry="16" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2"/>
    <ellipse cx="178" cy="95" rx="7" ry="16" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2"/>
    <!-- Ears back (white shell) -->
    <path d="M 34 58 C 26 32, 32 14, 46 16 C 58 18, 66 32, 70 44 Z" fill="#F3F2FC" stroke="#B3B8DC" stroke-width="2.4"/>
    <path d="M 166 58 C 174 32, 168 14, 154 16 C 142 18, 134 32, 130 44 Z" fill="#F3F2FC" stroke="#B3B8DC" stroke-width="2.4"/>
    <!-- Legs -->
    <ellipse cx="70" cy="184" rx="17" ry="11" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.2"/>
    <ellipse cx="130" cy="184" rx="17" ry="11" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.2"/>
    <!-- Torso -->
    <path d="M 58 128 C 58 118, 142 118, 142 128 C 152 150, 146 182, 100 184 C 54 182, 48 150, 58 128 Z" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.4"/>
    <!-- Backpack -->
    <rect x="72" y="128" width="56" height="42" rx="13" fill="#EDEBFB" stroke="#B2B7DC" stroke-width="2"/>
    <rect x="90" y="134" width="20" height="4" rx="2" fill="#8BE9FF"/>
    <path d="M 82 138 L 82 166 M 118 138 L 118 166" stroke="#D5D1F0" stroke-width="1.8"/>
    <!-- Pink curly tail prominent -->
    <path d="M 100 170 C 88 178, 96 193, 108 188 C 118 184, 114 174, 106 178 C 102 180, 104 184, 107 183" stroke="#F39AC6" stroke-width="6" fill="none" stroke-linecap="round"/>
    <!-- Helmet back -->
    <rect x="86" y="11" width="28" height="9" rx="4.5" fill="none" stroke="#B3B8DC" stroke-width="2.6"/>
    <ellipse cx="100" cy="78" rx="75" ry="63" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.6"/>
    <path d="M 50 46 Q 100 28 150 46" stroke="rgba(255,255,255,0.85)" stroke-width="5" fill="none" stroke-linecap="round"/>
    <path d="M 34 92 Q 100 118 166 92" stroke="#D4D0F0" stroke-width="2.2" fill="none"/>
    <rect x="88" y="104" width="24" height="6" rx="3" fill="#E3E0F7"/>
  </svg>`;
}

// Peeking over window top edge: head + two paws resting on border, clipped nicely
function mechaPeek(id, state = 'happy') {
  return `<svg width="100%" height="100%" viewBox="0 0 200 132" style="overflow:visible" xmlns="http://www.w3.org/2000/svg">
    ${mechaDefs(id)}
    <path d="M 38 58 C 28 34, 34 14, 48 16 C 60 18, 68 32, 72 44 Z" fill="#F9FAFF" stroke="#B3B8DC" stroke-width="2.5"/>
    <path d="M 43 52 C 37 35, 41 25, 48 26 C 56 27, 62 36, 64 44 Z" fill="#F7A8D0"/>
    <path d="M 162 58 C 172 34, 166 14, 152 16 C 140 18, 132 32, 128 44 Z" fill="#F9FAFF" stroke="#B3B8DC" stroke-width="2.5"/>
    <path d="M 157 52 C 163 35, 159 25, 152 26 C 144 27, 138 36, 136 44 Z" fill="#F7A8D0"/>
    <ellipse cx="25" cy="92" rx="8" ry="15" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2"/>
    <ellipse cx="175" cy="92" rx="8" ry="15" fill="#ECEBFA" stroke="#A3A9D3" stroke-width="2"/>
    <ellipse cx="100" cy="80" rx="72" ry="58" fill="url(#mg-${id})" stroke="#B5BADB" stroke-width="2.4"/>
    <path d="M 44 74 C 44 48, 156 48, 156 74 C 159 102, 132 114, 100 114 C 68 114, 41 102, 44 74 Z" fill="url(#mv-${id})"/>
    ${visorEyes(state, id).replace(/cy="81"/g, 'cy="83"')}
    <ellipse cx="100" cy="103" rx="14" ry="9.5" fill="url(#msn-${id})"/>
    <ellipse cx="95" cy="103" rx="2" ry="3.4" fill="#C45B87"/><ellipse cx="105" cy="103" rx="2" ry="3.4" fill="#C45B87"/>
    <!-- Two cute paws resting on window rim -->
    <ellipse cx="56" cy="124" rx="14" ry="10" fill="#FFFFFF" stroke="#C9C6E8" stroke-width="2"/>
    <ellipse cx="144" cy="124" rx="14" ry="10" fill="#FFFFFF" stroke="#C9C6E8" stroke-width="2"/>
  </svg>`;
}

// ================== Chibi dark-hair boy (ref v1 style, vector) ==================
function boyHeadGroup(state = 'normal') {
  // Centered around head cx=100 cy=78, hair top y=8
  let eyes = '';
  if (state === 'happy') {
    eyes = `<path d="M71 85 Q80 76 89 85" stroke="#26243D" stroke-width="3.4" fill="none" stroke-linecap="round"/><path d="M111 85 Q120 76 129 85" stroke="#26243D" stroke-width="3.4" fill="none" stroke-linecap="round"/>`;
  } else if (state === 'sleepy') {
    eyes = `<path d="M71 86 Q80 91 89 86" stroke="#26243D" stroke-width="3" fill="none" stroke-linecap="round"/><path d="M111 86 Q120 91 129 86" stroke="#26243D" stroke-width="3" fill="none" stroke-linecap="round"/>`;
  } else if (state === 'surprised') {
    eyes = `<circle cx="80" cy="86" r="8.5" fill="#FFF" stroke="#26243D" stroke-width="2.4"/><circle cx="80" cy="86" r="4.5" fill="#5C4DA8"/><circle cx="120" cy="86" r="8.5" fill="#FFF" stroke="#26243D" stroke-width="2.4"/><circle cx="120" cy="86" r="4.5" fill="#5C4DA8"/>`;
  } else {
    const irisGrad = state === 'angry' ? '#5A4B9E' : '#7A67D8';
    eyes = `
      <g><ellipse cx="80" cy="86" rx="9" ry="11" fill="#FFFFFF"/><ellipse cx="80" cy="87" rx="7.4" ry="9.6" fill="${irisGrad}"/><ellipse cx="80" cy="88" rx="4.2" ry="6" fill="#252244"/><circle cx="77.2" cy="83" r="2.8" fill="#fff"/><circle cx="83" cy="91" r="1.4" fill="#fff"/><path d="M70 79 Q80 72 90 78" stroke="#232138" stroke-width="3.4" fill="none" stroke-linecap="round"/></g>
      <g><ellipse cx="120" cy="86" rx="9" ry="11" fill="#FFFFFF"/><ellipse cx="120" cy="87" rx="7.4" ry="9.6" fill="${irisGrad}"/><ellipse cx="120" cy="88" rx="4.2" ry="6" fill="#252244"/><circle cx="117.2" cy="83" r="2.8" fill="#fff"/><circle cx="123" cy="91" r="1.4" fill="#fff"/><path d="M110 78 Q120 72 130 79" stroke="#232138" stroke-width="3.4" fill="none" stroke-linecap="round"/></g>`;
  }
  let mouth = `<path d="M95 102 Q100 105 105 102" stroke="#9B5E68" stroke-width="2" fill="none" stroke-linecap="round"/>`;
  if (state === 'happy') mouth = `<path d="M92 101 Q100 111 108 101 Z" fill="#D9748A" stroke="#9B5E68" stroke-width="1.6"/>`;
  if (state === 'surprised') mouth = `<ellipse cx="100" cy="104" rx="4" ry="5" fill="#D9748A"/>`;
  if (state === 'angry') mouth = `<path d="M93 105 Q100 101 107 105" stroke="#9B5E68" stroke-width="2.2" fill="none"/>`;

  let extras = '';
  if (state === 'wonder') extras = `<text x="146" y="62" font-size="24" font-weight="800" fill="#8B7CF6">?</text>`;
  if (state === 'sleepy') extras = `<text x="142" y="56" font-size="20" font-weight="800" fill="#7C72E8">Z</text><text x="156" y="44" font-size="14" font-weight="800" fill="#A89BF5">z</text>`;
  if (state === 'angry') extras = `<path d="M138 54 l6 6 m-6 0 l6-6 m-3-3 v12 m-6-6 h12" stroke="#F06A8A" stroke-width="2.4" stroke-linecap="round"/>`;
  if (state === 'sparkle') extras = `<path d="M150 52 L154 62 L164 66 L154 70 L150 80 L146 70 L136 66 L146 62 Z" fill="#FFD66B"/>`;

  return `
  <!-- Back hair with spiky tousled tufts -->
  <path d="M 44 100 L 34 86 L 43 78 L 33 60 L 46 56 L 42 38 L 58 38 L 62 22 L 80 26 L 92 10 L 108 22 L 124 10 L 130 26 L 148 24 L 150 40 L 164 44 L 158 60 L 168 70 L 158 82 L 162 100 L 148 110 L 140 104 L 60 104 L 52 112 Z" fill="#232137" stroke="#1C1A2E" stroke-width="2" stroke-linejoin="round"/>
  <!-- Hood collar behind -->
  <path d="M 56 114 C 52 98, 148 98, 144 114 L 136 124 L 64 124 Z" fill="#8C7BF2" stroke="#2D2B47" stroke-width="2"/>
  <!-- Neck & Face -->
  <rect x="92" y="106" width="16" height="14" rx="5" fill="#F6D8CC"/>
  <path d="M 56 78 C 56 54, 144 54, 144 78 C 144 100, 124 114, 100 115 C 76 114, 56 100, 56 78 Z" fill="#FDE9DF" stroke="#2B2842" stroke-width="2"/>
  <!-- Ears -->
  <ellipse cx="55" cy="86" rx="5.5" ry="8" fill="#FBE3D8" stroke="#2B2842" stroke-width="1.8"/>
  <ellipse cx="145" cy="86" rx="5.5" ry="8" fill="#FBE3D8" stroke="#2B2842" stroke-width="1.8"/>
  <ellipse cx="70" cy="96" rx="6.5" ry="3.2" fill="#F7A8B8" opacity="0.55"/>
  <ellipse cx="130" cy="96" rx="6.5" ry="3.2" fill="#F7A8B8" opacity="0.55"/>
  ${eyes}${mouth}
  <!-- Front bangs layered -->
  <path d="M 46 84 L 42 58 L 54 32 L 78 20 L 104 16 L 130 22 L 152 40 L 158 64 L 150 86 L 142 66 L 138 84 L 126 60 L 122 80 L 108 56 L 102 74 L 88 54 L 80 78 L 70 60 L 62 86 L 56 68 Z" fill="#2E2B47" stroke="#211F36" stroke-width="2" stroke-linejoin="round"/>
  <!-- Hair highlight strands -->
  <path d="M 76 30 Q 70 44 72 58 M 92 26 Q 90 42 88 56 M 110 28 Q 114 42 112 54 M 124 32 Q 130 46 128 58" stroke="#63568F" stroke-width="2.2" fill="none" stroke-linecap="round" opacity="0.8"/>
  <!-- Purple pixel clover hair clip (left side) -->
  <g fill="#9B7BFF" stroke="#4A3B9E" stroke-width="1.2">
    <rect x="56" y="46" width="7" height="7" rx="1.5"/><rect x="64.5" y="46" width="7" height="7" rx="1.5"/>
    <rect x="56" y="54.5" width="7" height="7" rx="1.5"/><rect x="64.5" y="54.5" width="7" height="7" rx="1.5"/>
  </g>
  ${extras}`;
}

function boyFullSVG(id, state = 'normal', holdingPig = false) {
  const pigMini = `<g transform="translate(64,142) scale(0.36)">
    <ellipse cx="45" cy="28" rx="14" ry="12" fill="#fff" stroke="#23264C" stroke-width="5"/><ellipse cx="155" cy="28" rx="14" ry="12" fill="#fff" stroke="#23264C" stroke-width="5"/>
    <ellipse cx="100" cy="68" rx="64" ry="50" fill="#FFFFFF" stroke="#23264C" stroke-width="6"/>
    <rect x="76" y="62" width="48" height="28" rx="12" fill="#23264C"/><ellipse cx="90" cy="76" rx="3.5" ry="6" fill="#fff"/><ellipse cx="110" cy="76" rx="3.5" ry="6" fill="#fff"/>
  </g>`;
  return `<svg width="100%" height="100%" viewBox="0 0 200 292" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="100" cy="282" rx="48" ry="6" fill="rgba(50,40,100,0.12)"/>
    <!-- Legs -->
    <rect x="77" y="216" width="14" height="42" rx="6" fill="#FBE3D8"/><rect x="109" y="216" width="14" height="42" rx="6" fill="#FBE3D8"/>
    <rect x="76" y="242" width="16" height="12" rx="3" fill="#FFFFFF" stroke="#3A3558" stroke-width="1.5"/><rect x="108" y="242" width="16" height="12" rx="3" fill="#FFFFFF" stroke="#3A3558" stroke-width="1.5"/>
    <!-- Sneakers -->
    <path d="M 64 266 C 64 252, 92 252, 95 266 L 95 276 L 62 276 Z" fill="#FFFFFF" stroke="#2D2B47" stroke-width="2"/>
    <path d="M 66 264 L 93 264" stroke="#8C7BF2" stroke-width="4"/>
    <rect x="60" y="273" width="37" height="5" rx="2" fill="#2D2B47"/>
    <path d="M 105 266 C 108 252, 136 252, 136 266 L 138 276 L 105 276 Z" fill="#FFFFFF" stroke="#2D2B47" stroke-width="2"/>
    <path d="M 107 264 L 134 264" stroke="#8C7BF2" stroke-width="4"/>
    <rect x="103" y="273" width="37" height="5" rx="2" fill="#2D2B47"/>
    <!-- Shorts -->
    <path d="M 72 198 L 128 198 L 130 224 L 103 224 L 100 212 L 97 224 L 70 224 Z" fill="#2A2D47" stroke="#1E2036" stroke-width="2"/>
    <!-- Arms -->
    <path d="M 62 132 C 46 146, 46 176, 56 190 L 68 184 L 72 140 Z" fill="#272940" stroke="#1E2036" stroke-width="2"/>
    <path d="M 138 132 C 154 146, 154 176, 144 190 L 132 184 L 128 140 Z" fill="#272940" stroke="#1E2036" stroke-width="2"/>
    <circle cx="62" cy="192" r="7" fill="#FBE3D8"/><circle cx="138" cy="192" r="7" fill="#FBE3D8"/>
    <!-- Jacket body -->
    <path d="M 66 122 C 80 114, 120 114, 134 122 C 144 140, 144 182, 134 200 L 66 200 C 56 182, 56 140, 66 122 Z" fill="#F5F5FC" stroke="#2D2B47" stroke-width="2.2"/>
    <!-- Purple hood inner -->
    <path d="M 74 120 L 100 136 L 126 120 L 118 116 L 100 126 L 82 116 Z" fill="#8C7BF2"/>
    <!-- Dark navy side panels / straps -->
    <path d="M 66 126 L 78 128 L 78 198 L 66 198 Z" fill="#2A2D47"/><path d="M 134 126 L 122 128 L 122 198 L 134 198 Z" fill="#2A2D47"/>
    <line x1="100" y1="132" x2="100" y2="200" stroke="#8C7BF2" stroke-width="2.4"/>
    <!-- Tiny pig badge on jacket -->
    <circle cx="110" cy="150" r="7" fill="#fff" stroke="#8C7BF2" stroke-width="1.5"/><rect x="107" y="149" width="6" height="4" rx="1.5" fill="#23264C"/>
    ${holdingPig ? pigMini : ''}
    ${holdingPig ? `<ellipse cx="76" cy="164" rx="11" ry="8" fill="#FBE3D8"/><ellipse cx="124" cy="164" rx="11" ry="8" fill="#FBE3D8"/>` : ''}
    <g>${boyHeadGroup(state)}</g>
  </svg>`;
}

function boyPeekSVG(state = 'normal') {
  return `<svg width="100%" height="100%" viewBox="0 30 200 118" style="overflow:visible" xmlns="http://www.w3.org/2000/svg">
    <!-- Shoulders leaning forward -->
    <path d="M 48 148 C 52 118, 148 118, 152 148 Z" fill="#F5F5FC" stroke="#2D2B47" stroke-width="2"/>
    <path d="M 52 132 L 68 126 L 68 146 L 52 146 Z M 148 132 L 132 126 L 132 146 L 148 146 Z" fill="#272940"/>
    ${boyHeadGroup(state)}
    <!-- Little hands on window edge -->
    <g fill="#FDE9DF" stroke="#2B2842" stroke-width="2">
      <path d="M 54 138 C 50 130, 70 130, 68 138 L 68 146 L 54 146 Z"/>
      <path d="M 132 138 C 130 130, 150 130, 146 138 L 146 146 L 132 146 Z"/>
    </g>
  </svg>`;
}

// Floating UI card using boy peeking or mecha peeking
function floatCardUI(type = 'boy') {
  const isBoy = type === 'boy';
  const accent = isBoy ? '#8B7CF6' : '#7D8CFF';
  const pink = isBoy ? '#B794F6' : '#F39AC6';
  const titleIcon = isBoy
    ? pigLogoSVG(38, 'wint')
    : `<div style="width:44px;height:44px">${mechaFront('wini', 'happy')}</div>`;
  const peeker = isBoy ? boyPeekSVG('normal') : mechaPeek('wpeek', 'happy');
  return `<div style="position:relative;width:620px;border-radius:18px;background:linear-gradient(145deg,#26294E 0%,#35396E 100%);border:1px solid rgba(165,170,255,0.42);box-shadow:0 20px 44px -12px rgba(25,22,70,0.48),0 0 0 4px rgba(139,124,246,0.06);color:#F4F2FF;font-family:'Segoe UI','Microsoft YaHei',sans-serif;padding:20px 24px 20px">
    <!-- Peeking mascot sitting on top-right rim -->
    <div style="position:absolute;right:34px;top:-86px;width:168px;height:96px;display:flex;align-items:flex-end;justify-content:center;pointer-events:none">${peeker}</div>

    <div style="display:flex;align-items:center;gap:12px;margin-top:8px">
      ${titleIcon}
      <div>
        <div style="font-size:24px;font-weight:800;font-style:italic;letter-spacing:0.03em;line-height:1.05">PIG</div>
        <div style="font-size:11.5px;color:#B9BCE4;margin-top:3px;display:flex;align-items:center;gap:6px"><span style="width:7px;height:7px;background:#4ADE80;border-radius:50%;display:inline-block;box-shadow:0 0 6px rgba(74,222,128,0.6)"></span>运行中 · 轻松陪伴</div>
      </div>
      <div style="margin-left:auto;display:flex;gap:10px;margin-top:-22px">
        <div style="width:32px;height:32px;border-radius:50%;background:rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:center;color:#D5D6F5;font-size:16px">−</div>
        <div style="width:32px;height:32px;border-radius:50%;background:rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:center;color:#D5D6F5;font-size:15px">×</div>
      </div>
    </div>

    <div style="margin-top:16px;display:flex;flex-direction:column;gap:10px">
      <div style="align-self:flex-end;max-width:72%;background:linear-gradient(135deg,${accent},${pink});color:#fff;font-size:13px;padding:9px 14px;border-radius:14px 14px 4px 14px">今天还有时间听一场冷原子讲座吗？</div>
      <div style="max-width:88%;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.09);font-size:13px;line-height:1.6;padding:10px 14px;border-radius:14px 14px 14px 4px;color:#EDEFFF">
        帮你找到了 <b style="color:#C6B8FF">3 场相关讲座</b>。周四下午 16:00 有一场和你最近的笔记最贴近，已标在你的空闲时段里啦。
        <div style="display:flex;gap:8px;margin-top:9px">
          <span style="background:rgba(139,124,246,0.24);border:1px solid rgba(165,150,255,0.3);padding:4px 9px;border-radius:8px;font-size:11.5px;color:#DCD4FF">周四 16:00 · 冷原子</span>
          <span style="background:rgba(255,255,255,0.07);padding:4px 9px;border-radius:8px;font-size:11.5px;color:#C9CBEF">局域网缓存可用</span>
        </div>
      </div>
    </div>

    <div style="margin-top:14px;background:rgba(20,22,48,0.42);border:1px solid rgba(170,175,255,0.22);border-radius:12px;padding:8px 8px 8px 14px;display:flex;align-items:center;gap:10px">
      <span style="color:#9C9FD6;font-size:12.5px;flex:1">和 PIG 说点什么…</span>
      <span style="background:linear-gradient(135deg,#8B7CF6,#B794F6);color:#fff;font-size:12px;font-weight:600;padding:7px 15px;border-radius:9px">发送</span>
    </div>
  </div>`;
}

// Pixel paw, heart, signal icons & mini pig blobs for decorative stickers
const pawSvg = (color = '#9B7BFF') => `<svg width="28" height="26" viewBox="0 0 28 26"><ellipse cx="6" cy="9" rx="3" ry="4"/><ellipse cx="12" cy="5" rx="3" ry="4"/><ellipse cx="18" cy="6" rx="3" ry="4"/><ellipse cx="23" cy="11" rx="2.6" ry="3.6"/><path d="M7 20 C6 14 22 14 21 20 C20 24 15 22 14 23 C13 22 8 24 7 20 Z" fill="${color}"/></svg>`.replace('ellipse', `ellipse fill="${color}"`).replace('<ellipse fill="' + color + '" cx="12"', `<ellipse fill="${color}" cx="12"`).replace('<ellipse fill="' + color + '" cx="18"', `<ellipse fill="${color}" cx="18"`).replace('<ellipse fill="' + color + '" cx="23"', `<ellipse fill="${color}" cx="23"`);

function stickerSet(kind = 'purple') {
  const c1 = kind === 'purple' ? '#9B7BFF' : '#F39AC6';
  const c2 = kind === 'purple' ? '#7B62E8' : '#B48AE8';
  return `<div style="display:flex;align-items:center;gap:18px">
    <span style="display:inline-block;width:24px;height:24px">${icPaw(c1)}</span>
    <span style="display:inline-block;width:24px;height:24px">${icPaw(c2)}</span>
    <svg width="26" height="26" viewBox="0 0 26 26"><path d="M13 24 L13 2 L15 11 L24 13 L15 15 L13 24 Z M13 2 L11 11 L2 13 L11 15 L13 24 Z" fill="${c1}"/></svg>
    <svg width="24" height="24" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" fill="${c1}" opacity="0.8"/><rect x="11" y="3" width="7" height="7" fill="${c2}"/><rect x="3" y="11" width="7" height="7" fill="${c2}"/><rect x="11" y="11" width="7" height="7" fill="${c1}" opacity="0.5"/></svg>
    <svg width="26" height="24" viewBox="0 0 26 24"><ellipse cx="13" cy="12" rx="11" ry="8.5" fill="${kind === 'purple' ? '#F3B6CE' : '#F7A8CE'}"/><ellipse cx="9" cy="12" rx="2" ry="3.6" fill="#7A4E6B"/><ellipse cx="17" cy="12" rx="2" ry="3.6" fill="#7A4E6B"/></svg>
  </div>`;
}
function icPaw(color) {
  return `<svg viewBox="0 0 28 26" width="24" height="24"><g fill="${color}"><ellipse cx="6" cy="9" rx="2.6" ry="3.5"/><ellipse cx="11.5" cy="5" rx="2.6" ry="3.5"/><ellipse cx="17" cy="5.5" rx="2.6" ry="3.5"/><ellipse cx="22" cy="10" rx="2.4" ry="3.2"/><path d="M7 20 C6 14 22 14 21 20 C20 23.5 15 22 14 22.5 C13 22 8 23.5 7 20 Z"/></g></svg>`;
}

const BASE_BOARD_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1680px;height:1320px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
.card{background:rgba(255,255,255,0.92);border:1px solid rgba(255,255,255,0.85);border-radius:18px;box-shadow:0 14px 32px -14px rgba(70,60,140,0.20);position:relative;padding:20px 24px}
.tag{display:inline-block;background:linear-gradient(135deg,#8B7CF6,#A88BFA);color:#fff;font-size:13px;font-weight:700;padding:5px 14px;border-radius:14px;margin-bottom:14px;letter-spacing:0.02em}
.sub-label{font-size:13px;font-weight:700;color:#33304F;text-align:center;margin-top:8px}
`;

// ================== Board 1: Boy + White Pig Logo ==================
function buildBoard1() {
  const exprs = [['happy','开心'], ['wonder','疑惑'], ['surprised','惊讶'], ['sleepy','困倦'], ['angry','生气'], ['sparkle','闪亮']];
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${BASE_BOARD_CSS}
  html,body{background:radial-gradient(circle at 85% 15%, #E6E1FF 0%, #F4F2FF 42%, #E2E6FA 100%);padding:30px 38px;color:#26264A}
  .top{height:136px;display:flex;align-items:center;gap:24px;padding:0 12px 20px}
  .top h1{font-size:64px;font-style:italic;font-weight:900;letter-spacing:0.02em;color:#24264C;line-height:1}
  .top .sub{font-size:16px;color:#4B4A72;margin-top:8px;font-weight:600}
  .top .slogan{font-size:26px;font-style:italic;font-weight:600;color:#3A365E;margin-left:20px}
  .grid{display:grid;grid-template-columns:640px 300px 1fr;grid-template-rows:590px 440px;gap:20px}
  .tri{display:grid;grid-template-columns:1fr 1fr;gap:8px;height:455px}
  .pose-box{background:#F7F6FE;border-radius:14px;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:8px 4px 12px}
  .exp-grid{display:grid;grid-template-columns:1fr;gap:8px;margin-top:2px}
  .exp-card{background:#F7F6FE;border-radius:14px;display:flex;align-items:center;justify-content:center;height:160px;overflow:hidden;position:relative;margin-bottom:0}
  .exp-card .lbl{position:absolute;bottom:8px;font-size:11.5px;color:#6E6899;font-weight:600}
  .exp-grid{grid-template-columns:1fr 1fr;gap:9px}
  .pets-row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;align-items:end;height:305px}
  .pet-pose{background:#F8F6FF;border-radius:14px;height:142px;display:flex;flex-direction:column;align-items:center;justify-content:center;position:relative}
  .logo-area{display:grid;grid-template-columns:1.4fr 1fr;gap:14px;align-items:center;height:270px}
  .app-icons{display:flex;gap:14px;align-items:center}
  .appic{width:100px;height:100px;border-radius:26px;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 20px rgba(80,60,180,0.22)}
  .pal{display:flex;gap:12px;align-items:center}
  .dot{width:40px;height:40px;border-radius:50%;box-shadow:inset 0 0 0 2px rgba(0,0,0,0.05)}
  </style></head><body>
  <div class="top">
    <div style="width:130px;height:100px">${pigLogoSVG(124, 't1')}</div>
    <div><h1>PIG</h1><div class="sub">Personal Intelligence Grid</div></div>
    <div style="width:2px;height:84px;background:#B9B2E8"></div>
    <div class="slogan">你的个人智能伙伴</div>
    <div style="margin-left:auto;font-size:12px;color:#7A74A8;background:rgba(255,255,255,0.7);padding:6px 12px;border-radius:10px">方案一 · Q 版少年搭档 + 白色猪球 Logo（按你给的参考图用矢量重绘）</div>
  </div>

  <div class="grid">
    <div class="card">
      <div class="tag">角色形象 · Q 版少年（正视 + 抱猪球玩偶）</div>
      <div class="tri" style="height:452px">
        <div class="pose-box"><div style="width:208px;height:392px">${boyFullSVG('bf1', 'normal')}</div><div class="sub-label">日常形态 · 连帽机能外套</div></div>
        <div class="pose-box"><div style="width:208px;height:392px">${boyFullSVG('bf2', 'happy', true)}</div><div class="sub-label">与白色猪球玩偶搭档</div></div>
      </div>
    </div>

    <div class="card" style="padding:18px 16px">
      <div class="tag">角色表情 · 差分</div>
      <div class="exp-grid">
        ${exprs.map(e => `<div class="exp-card"><div style="width:118px;height:126px;margin-top:-12px"><svg viewBox="20 0 160 124" width="100%" height="100%"><g>${boyHeadGroup(e[0])}</g></svg></div><span class="lbl">${e[1]}</span></div>`).join('')}
      </div>
    </div>

    <div class="card" style="background:transparent;border:none;box-shadow:none;padding:0;display:flex;align-items:flex-start;justify-content:center;padding-top:56px">
      ${floatCardUI('boy')}
    </div>

    <div class="card" style="grid-column:1 / span 2">
      <div class="tag">Logo / 品牌标志 &amp; 图标 &amp; 像素小猪团子</div>
      <div class="logo-area" style="grid-template-columns:1.05fr 1fr;gap:16px">
        <div style="display:flex;align-items:center;gap:14px">
          ${pigLogoSVG(120, 'b1l')}
          <div><div style="font-size:56px;font-weight:900;font-style:italic;color:#26284E;line-height:1">PIG</div><div style="font-size:12px;color:#4E4B76;margin-top:6px;font-weight:600">Personal Intelligence Grid</div></div>
        </div>
        <div class="app-icons">
          <div class="appic" style="background:linear-gradient(135deg,#B79CFF,#8E72F5)">${pigLogoSVG(76, 'ap1')}</div>
          <div class="appic" style="background:#26284E">${pigLogoSVG(76, 'ap2')}</div>
          <div class="appic" style="background:#F2EEFF;border:1px solid #E2DAFF">${pigLogoSVG(76, 'ap3')}</div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;padding-top:12px;border-top:1px solid #ECE8FA">
        ${stickerSet('purple')}
        <div class="pal">
          ${['#8B7CF6','#B794F6','#D6D0FF','#F2F0FF','#26284E'].map(c=>`<span class="dot" style="background:${c}"></span>`).join('')}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="tag">应用内桌面伙伴</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:10px;height:336px">
        <div class="pet-pose"><div style="width:82px;height:120px">${boyFullSVG('bp1', 'sleepy')}</div><div class="sub-label">趴着打盹</div></div>
        <div class="pet-pose"><div style="width:82px;height:120px">${boyFullSVG('bp2', 'happy', true)}</div><div class="sub-label">抱着小猪</div></div>
        <div class="pet-pose"><div style="width:82px;height:120px">${boyFullSVG('bp3', 'sparkle')}</div><div class="sub-label">发现新线索</div></div>
        <div class="pet-pose"><div style="width:82px;height:120px">${boyFullSVG('bp4', 'wonder')}</div><div class="sub-label">等你提问</div></div>
      </div>
    </div>
  </div>
  <div style="margin-top:14px;font-size:12px;color:#6A649A;padding:0 8px">注：原参考图副标写的是 “Personal Intelligent Guardian”，此处 Logo 暂按项目架构原名保留 “Personal Intelligence Grid”，具体用哪个由你下题拍板。</div>
  </body></html>`;
}

// ================== Board 2: Mecha Cat-Ear Pig Ball ==================
function buildBoard2() {
  const exprs = [['happy','弯眼笑'], ['normal','圆亮眼'], ['sleep','困困'], ['wonder','疑惑'], ['love','爱心'], ['angry','气鼓鼓']];
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${BASE_BOARD_CSS}
  html,body{background:radial-gradient(circle at 80% 10%, #DDD9FF 0%, #F3F1FF 45%, #E3E8FC 100%);padding:30px 38px;color:#23264A}
  .top{height:130px;display:flex;align-items:center;gap:20px;padding:0 10px 18px}
  .top h1{font-size:62px;font-style:italic;font-weight:900;color:#23264C;line-height:1}
  .top .sub{font-size:15px;color:#4B4A72;margin-top:8px;font-weight:600}
  .top .slogan{font-size:26px;font-style:italic;font-weight:600;color:#3A365E;margin-left:16px}
  .grid{display:grid;grid-template-columns:630px 316px 1fr;grid-template-rows:590px 440px;gap:20px}
  .tri{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;height:462px}
  .pose-box{background:#F7F6FE;border-radius:14px;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:10px 4px 14px}
  .exp-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
  .exp-card{background:#F7F6FE;border-radius:14px;display:flex;flex-direction:column;align-items:center;justify-content:center;height:164px;position:relative}
  .exp-card .lbl{font-size:11px;color:#6E6899;font-weight:600;margin-top:-4px}
  .logo-area{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:center;height:270px}
  .appic{width:98px;height:98px;border-radius:26px;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 20px rgba(80,60,180,0.20);overflow:hidden}
  .pal{display:flex;gap:12px;align-items:center}
  .dot{width:38px;height:38px;border-radius:50%;box-shadow:inset 0 0 0 2px rgba(0,0,0,0.05)}
  .acts{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;height:286px}
  .act-box{background:#F8F6FF;border-radius:14px;display:flex;flex-direction:column;align-items:center;justify-content:center;padding-top:6px}
  </style></head><body>
  <div class="top">
    <div style="width:130px;height:120px">${mechaFront('mlogo', 'happy')}</div>
    <div><h1>PIG</h1><div class="sub">Personal Intelligence Grid</div></div>
    <div style="width:2px;height:82px;background:#B9B2E8"></div>
    <div class="slogan">你的个人智能伙伴</div>
    <div style="margin-left:auto;font-size:12px;color:#7A74A8;background:rgba(255,255,255,0.75);padding:6px 12px;border-radius:10px">方案二 · 猫耳机甲猪球（全矢量可动 Pet 潜力最高）</div>
  </div>

  <div class="grid">
    <div class="card">
      <div class="tag">三视图 · 角色形象</div>
      <div class="tri">
        <div class="pose-box"><div style="width:188px;height:400px">${mechaFront('mfront', 'normal')}</div><div class="sub-label">正视图</div></div>
        <div class="pose-box"><div style="width:188px;height:400px">${mechaSide('mside')}</div><div class="sub-label">侧视图（同心耳麦）</div></div>
        <div class="pose-box"><div style="width:188px;height:400px">${mechaBack('mback')}</div><div class="sub-label">背视图（小卷尾）</div></div>
      </div>
    </div>

    <div class="card" style="padding:18px 16px">
      <div class="tag">表情集 · 面罩发光眼差分</div>
      <div class="exp-grid">
        ${exprs.map(e => `<div class="exp-card"><div style="width:126px;height:126px;margin-top:-2px">${mechaFront('me-' + e[0], e[0])}</div><div class="lbl" style="margin-top:-22px">${e[1]}</div></div>`).join('')}
      </div>
    </div>

    <div class="card" style="background:transparent;border:none;box-shadow:none;padding:0;display:flex;align-items:flex-start;justify-content:center;padding-top:64px">
      ${floatCardUI('mecha')}
    </div>

    <div class="card" style="grid-column:1 / span 2">
      <div class="tag">Logo · 品牌标志 &amp; 其他矢量小素材</div>
      <div class="logo-area" style="grid-template-columns:1.25fr 1fr 0.75fr;gap:14px">
        <div style="display:flex;align-items:center;gap:12px">
          <div style="width:116px;height:116px">${mechaFront('ml2', 'normal')}</div>
          <div><div style="font-size:52px;font-weight:900;font-style:italic;color:#23264C;line-height:1">PIG</div><div style="font-size:11.5px;color:#4E4B76;margin-top:6px;font-weight:600">Personal Intelligence Grid</div></div>
        </div>
        <div style="display:flex;gap:12px">
          <div class="appic" style="background:linear-gradient(135deg,#FFB8DC,#C49BFF)"><div style="width:88px;height:88px">${mechaFront('ap1m', 'happy')}</div></div>
          <div class="appic" style="background:#25284E"><div style="width:88px;height:88px">${mechaFront('ap2m', 'happy')}</div></div>
        </div>
        <div style="display:flex;flex-direction:column;gap:14px;align-items:center;justify-content:center">
          ${stickerSet('pink')}
          <div class="pal">${['#F39AC6','#B48AE8','#7B72D8','#D7E3F8','#23274E'].map(c=>`<span class="dot" style="background:${c};width:30px;height:30px"></span>`).join('')}</div>
        </div>
      </div>
      <div style="margin-top:8px;padding-top:10px;border-top:1px solid #ECE8FA;display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:#7A74A8">
        <span>配色方案：柔粉 · 柔紫 · 蓝紫 · 淡蓝灰 · 深靛蓝（同时支持浅色薰衣草与深色悬浮窗两套主题）</span>
        <span style="font-style:italic;font-weight:700;color:#5B4FC4;font-size:15px">和 PIG，一起更好！</span>
      </div>
    </div>

    <div class="card">
      <div class="tag">应用内宠物 · 动作差分</div>
      <div class="acts" style="grid-template-columns:1fr 1fr;height:300px;gap:8px">
        <div class="act-box"><div style="width:108px;height:114px">${mechaFront('a1', 'sleep')}</div><div class="sub-label">待机小憩 Zzz</div></div>
        <div class="act-box"><div style="width:108px;height:114px">${mechaFront('a2', 'love', 'hug-heart')}</div><div class="sub-label">抱爱心陪伴</div></div>
        <div class="act-box"><div style="width:108px;height:114px">${mechaFront('a3', 'excited', 'wave')}</div><div class="sub-label">打招呼 / 完成</div></div>
        <div class="act-box"><div style="width:112px;height:96px;margin-top:14px">${mechaPeek('a4', 'wonder')}</div><div class="sub-label">趴窗探头</div></div>
      </div>
    </div>
  </div>
  </body></html>`;
}

fs.writeFileSync(path.join(__dirname, 'board-1-boy-piglogo.html'), buildBoard1(), 'utf8');
fs.writeFileSync(path.join(__dirname, 'board-2-mecha-pig.html'), buildBoard2(), 'utf8');

// Also export a set of transparent Pet sprites for real desktop Pet use
const sprites = [
  ['pet-mecha-happy.png', mechaFront('sp1', 'happy')],
  ['pet-mecha-normal.png', mechaFront('sp2', 'normal')],
  ['pet-mecha-sleep.png', mechaFront('sp3', 'sleep')],
  ['pet-mecha-hug.png', mechaFront('sp4', 'love', 'hug-heart')],
  ['logo-pig-head.png', `<div style="width:260px;height:180px;display:flex;align-items:center;justify-content:center">${pigLogoSVG(240, 'sp5')}</div>`]
];
for (const [fname, inner] of sprites) {
  const h = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>html,body{margin:0;background:transparent;width:360px;height:400px;display:flex;align-items:center;justify-content:center;overflow:hidden}body>div{width:340px;height:370px;display:flex;align-items:center;justify-content:center}</style></head><body><div>${inner}</div></body></html>`;
  const tmpHtml = path.join(__dirname, `_tmp_${fname}.html`);
  fs.writeFileSync(tmpHtml, h, 'utf8');
}

const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const jobs = [
  ['board-1-boy-piglogo.html', 'board-1-boy-piglogo.png', 1680, 1320, false],
  ['board-2-mecha-pig.html', 'board-2-mecha-pig.png', 1680, 1320, false],
  ...sprites.map(([f]) => [`_tmp_${f}.html`, f, 360, 400, true])
];
for (const [src, outName, w, h, transparent] of jobs) {
  const out = path.join(__dirname, outName);
  const prof = path.join(__dirname, `.tmp-p-${outName}`);
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', `--user-data-dir=${prof}`, `--window-size=${w},${h}`, `--screenshot=${out}`
  ];
  if (transparent) args.push('--default-background-color=00000000');
  args.push('file:///' + path.join(__dirname, src).replace(/\\/g, '/'));
  const r = spawnSync(browser, args, { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(prof, { recursive: true, force: true });
  if (src.startsWith('_tmp_')) fs.rmSync(path.join(__dirname, src), { force: true });
  console.log(outName, fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL ' + (r.stderr || '').slice(0, 200));
}
