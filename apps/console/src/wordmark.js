/**
 * PIG 装饰花体字标 SVG（纯色填充 currentColor，非简单渐变色块）。
 * 花体衬线斜体字母 + 手写拖尾卷曲曲线与小星点缀。
 */
export function pigWordmarkSVG(className = 'pig-wordmark') {
  return `
<svg class="${className}" viewBox="0 0 210 74" role="img" aria-label="PIG">
  <g fill="currentColor">
    <text x="14" y="49" font-family="Georgia, 'Palatino Linotype', 'Times New Roman', serif" font-style="italic" font-weight="700" font-size="50" letter-spacing="2">P</text>
    <text x="63" y="47" font-family="Georgia, 'Palatino Linotype', 'Times New Roman', serif" font-style="italic" font-weight="700" font-size="47" letter-spacing="1">I</text>
    <text x="91" y="50" font-family="Georgia, 'Palatino Linotype', 'Times New Roman', serif" font-style="italic" font-weight="700" font-size="51">G</text>
    <!-- Decorative swash tail & curls -->
    <path d="M18 61 C 48 57, 108 65, 172 56 C 188 54, 196 48, 191 44 C 187 41, 181 45, 184 50"
          fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M31 18 C 24 11, 17 12, 15 17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity="0.85"/>
    <!-- Sparkle accents -->
    <path d="M176 18 L178.4 24.2 L184.5 26.5 L178.4 28.8 L176 35 L173.6 28.8 L167.5 26.5 L173.6 24.2 Z" opacity="0.9"/>
    <circle cx="193" cy="22" r="2.1" opacity="0.75"/>
  </g>
</svg>`;
}
