import math
from PIL import Image, ImageDraw

def rot_v(ox, oy, deg_ccw):
    r = math.radians(deg_ccw)
    c, s = math.cos(r), math.sin(r)
    return (ox * c + oy * s, -ox * s + oy * c)

def render_with_spec(canvas, spec, imgs, cx, cy, st):
    parts = spec['parts']
    neck = tuple(spec['neckLocal'])
    lean, sy, dx, dy = st['lean'], st['sy'], st['dx'], st['dy']

    def body_map(pt):
        qx, qy = rot_v(pt[0], pt[1] * sy, lean)
        return (cx + (qx + dx), cy + (qy + dy))

    placed = {}
    ordered = sorted(parts.items(), key=lambda kv: kv[1]['layer'])
    for name, sp in ordered:
        par = sp['parent']
        if par in ('body', 'body_root'):
            jp = body_map(sp['joint'])
            total_ang = sp['base_angle'] + st.get(name, 0.0) + lean
        elif par == 'head_rot':
            ql = rot_v(sp['joint'][0] - neck[0], sp['joint'][1] - neck[1], st['head_rot'])
            jp = body_map((neck[0] + ql[0], neck[1] + ql[1]))
            total_ang = st['head_rot'] + sp['base_angle'] + st.get(name, 0.0) + lean
        elif par == 'head_pivot':
            jp = body_map(neck)
            total_ang = st['head_rot'] + lean
        else:
            pwx, pwy, p_world_rot = placed[par]
            p_im, psp = imgs[par], parts[par]
            ox_px = (sp['joint_from_parent'][0] - psp['piv'][0]) * p_im.width
            oy_px = (sp['joint_from_parent'][1] - psp['piv'][1]) * p_im.height
            vx, vy = rot_v(ox_px, oy_px, p_world_rot)
            jp = (pwx + vx, pwy + vy)
            total_ang = p_world_rot + sp['base_angle'] + st.get(name, 0.0)

        im = imgs[name]
        lpx, lpy = sp['piv'][0] * im.width, sp['piv'][1] * im.height
        rot = im.rotate(total_ang, resample=Image.Resampling.BILINEAR, center=(lpx, lpy))
        canvas.alpha_composite(rot, (int(round(jp[0] - lpx)), int(round(jp[1] - lpy))))
        placed[name] = (jp[0], jp[1], total_ang)
    return placed
