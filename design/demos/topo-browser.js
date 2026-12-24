function drawTopos() {
  document.querySelectorAll('.topo-svg').forEach((svg) => {
    const W = Math.round(svg.parentElement.clientWidth);
    const H = Math.round(svg.parentElement.clientHeight);
    svg.setAttribute('width', String(W));
    svg.setAttribute('height', String(H));
    const uid = svg.dataset.uid || 'x';
    const blue = '#3B78E7', teal = '#22A07A';
    const xPC = Math.round(W * 0.24), wPC = 150, hPC = 104, yPC = Math.round(H * 0.5 - 52);
    const xR = W - 180, wR = 166, hR = 84;
    const yS = 20, yP = Math.round(H * 0.5 - 42), yN = H - 104;

    const card = (x, y, w, h, border, dash, bg) =>
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="${bg}" stroke="${border}" stroke-width="1.5"${dash ? ' stroke-dasharray="4 3"' : ''}/>`;
    const txt = (x, y, s, size, col, weight, anchor) =>
      `<text x="${x}" y="${y}" font-size="${size}" fill="${col}" font-weight="${weight || 400}"${anchor ? ` text-anchor="${anchor}"` : ''}>${s}</text>`;
    const meter = (x, y, w, ratio, fill, track = '#EDF1F7') =>
      `<rect x="${x}" y="${y}" width="${w}" height="7" rx="2" fill="${track}"/><rect x="${x}" y="${y}" width="${Math.round(w * ratio)}" height="7" rx="2" fill="${fill}"/>`;

    const chipHtml = (xR - (xPC + wPC)) > 185 ? `
      <rect x="${xR - 148}" y="${yS + 31}" width="62" height="20" rx="3" fill="#E4EEFF"/>
      ${txt(xR - 117, yS + 45, '算力派发', 10.5, '#2563EB', 600, 'middle')}
      <rect x="${xR - 148}" y="${yP + 31}" width="62" height="20" rx="3" fill="#E3F6EE"/>
      ${txt(xR - 117, yP + 45, '模型端点', 10.5, '#15805E', 600, 'middle')}
    ` : '';

    svg.innerHTML = `
      <defs>
        <marker id="mb-${uid}" markerWidth="8" markerHeight="8" refX="6.5" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="${blue}"/></marker>
        <marker id="mt-${uid}" markerWidth="8" markerHeight="8" refX="6.5" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="${teal}"/></marker>
        <pattern id="hr-${uid}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="#FFFFFF"/><line x1="0" y1="0" x2="0" y2="5" stroke="#D0D8E4" stroke-width="1.5"/></pattern>
      </defs>
      ${txt(14, H - 12, '蓝色=算力派发   青绿=模型端点   短划线=不可达', 11, '#7B8698')}

      ${card(14, 26, 110, 74, '#D5DCE8', true, '#F2F5F9')}
      ${txt(69, 51, '云 API', 12.5, '#6E798B', 600, 'middle')}
      ${txt(69, 74, '公网不可达', 11, '#D9534F', 600, 'middle')}
      <line x1="69" y1="100" x2="69" y2="134" stroke="#B8C3D3" stroke-width="1.6" stroke-dasharray="4 3"/>
      ${card(14, 134, 110, 44, '#C9D2E0', false, '#FFFFFF')}
      ${txt(69, 161, '网关 WAN ×', 11.5, '#475569', 600, 'middle')}
      <path d="M 124 156 H ${Math.round((124 + xPC) / 2)} V ${yPC + 34} H ${xPC - 4}" stroke="#C3CBD8" stroke-width="1.8" fill="none" stroke-dasharray="5 4"/>
      ${txt(Math.round((124 + xPC) / 2), yPC + 20, '断开', 11, '#D9534F', 600, 'middle')}

      <path d="M ${xPC + wPC} ${yPC + 28} H ${xPC + wPC + 34} V ${yS + 42} H ${xR - 4}" stroke="${blue}" stroke-width="2.2" fill="none" marker-end="url(#mb-${uid})"/>
      <path d="M ${xPC + wPC} ${yPC + 52} H ${xPC + wPC + 56} V ${yP + 42} H ${xR - 4}" stroke="${teal}" stroke-width="2.2" fill="none" marker-end="url(#mt-${uid})"/>
      <path d="M ${xPC + wPC} ${yPC + 78} H ${xPC + wPC + 78} V ${yN + 42} H ${xR - 4}" stroke="#B6C0D0" stroke-width="1.7" stroke-dasharray="4 3" fill="none"/>
      ${chipHtml}

      <g>${card(xPC, yPC, wPC, hPC, blue, false, '#FFFFFF').replace('stroke-width="1.5"', 'stroke-width="2.2"')}</g>
      <rect x="${xPC + 12}" y="${yPC - 11}" width="62" height="19" rx="3" fill="${blue}"/>
      ${txt(xPC + 43, yPC + 2, '手边使用', 10, '#FFFFFF', 600, 'middle')}
      ${txt(xPC + 14, yPC + 31, 'Node-PC', 12.5, '#222B3B', 700)}
      ${txt(xPC + 14, yPC + 53, '电量 78% · 市电', 11, '#5D6678')}
      ${meter(xPC + 14, yPC + 64, wPC - 28, 0.78, teal)}
      <rect x="${xPC + 14}" y="${yPC + 64}" width="24" height="7" fill="url(#hr-${uid})"/>
      ${txt(xPC + 14, yPC + 94, '本机负载 42%', 11, '#7A8596')}

      ${card(xR, yS, wR, hR, '#D5DEEA', false, '#FFFFFF')}
      ${txt(xR + 14, yS + 24, 'Node-Server', 12.5, '#222B3B', 700)}
      ${txt(xR + 14, yS + 45, '市电 · 闲置最优', 11, '#15805E', 600)}
      ${meter(xR + 14, yS + 57, wR - 28, 0.56, blue, '#E6F4EE')}
      ${txt(xR + 14, yS + 78, 'ASR / 向量模型就绪', 10.5, '#7A8596')}

      ${card(xR, yP, wR, hR, '#D5DEEA', false, '#FFFFFF')}
      ${txt(xR + 14, yP + 24, 'Node-Pad', 12.5, '#222B3B', 700)}
      ${txt(xR + 14, yP + 45, '64% · 慢充修正', 11, '#A86A00', 600)}
      ${meter(xR + 14, yP + 57, wR - 28, 0.64, '#E59A2B', '#FDF4E3')}
      ${txt(xR + 14, yP + 78, '供电受限 limited', 10.5, '#7A8596')}

      ${card(xR, yN, wR, hR, '#C9D2DF', true, '#F7F9FC')}
      ${txt(xR + 14, yN + 26, 'Node-NB', 12.5, '#6E798B', 700)}
      ${txt(xR + 14, yN + 48, '离线 · 电量未知', 11, '#8B95A6')}
      ${txt(xR + 14, yN + 70, '不派限时保障任务', 10.5, '#A16A6A')}
    `;
  });
}
window.addEventListener('load', drawTopos);
