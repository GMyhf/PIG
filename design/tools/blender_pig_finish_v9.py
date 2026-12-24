"""Blender 5.2 v9 finishing for twist-free curtain ears + EXACT inner-triangle closest-point pink coloring (no bleed)."""
import json
import struct
import time
from pathlib import Path
import numpy as np
import bpy
from mathutils.bvhtree import BVHTree
from mathutils import Vector

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
CFG = json.loads((D3 / 'pig-config.json').read_text(encoding='utf-8'))
INNER = np.load(D3 / 'ear-curtain-inner.npz')


def srgb_lin(hx):
    hx = hx.lstrip('#')
    vals = [int(hx[i:i+2], 16)/255.0 for i in (0, 2, 4)]
    return [(v/12.92 if v <= 0.04045 else ((v+0.055)/1.055)**2.4) for v in vals]


def sstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t*t*(3.0 - 2.0*t)


def apply_mod(obj, mod):
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.modifier_apply(modifier=mod.name)


def to_bl(arr):
    return np.column_stack([arr[:, 0], -arr[:, 2], arr[:, 1]])


def main():
    t0 = time.time()
    bpy.ops.wm.read_factory_settings(use_empty=True)

    for fn in ['pig-sdf-base.obj', 'pig-ear-folded-L.obj', 'pig-ear-folded-R.obj']:
        bpy.ops.wm.obj_import(filepath=str(D3 / fn), up_axis='Y', forward_axis='NEGATIVE_Z')
    objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    pig = objs[0]
    pig.name = 'PigSculpt'
    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.join()
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    rem = pig.modifiers.new('VoxelRemesh', 'REMESH')
    rem.mode = 'VOXEL'; rem.voxel_size = 0.0075; rem.use_smooth_shade = True
    apply_mod(pig, rem)
    sm = pig.modifiers.new('Smooth', 'SMOOTH')
    sm.factor = 0.5; sm.iterations = 8
    apply_mod(pig, sm)
    sub = pig.modifiers.new('Subsurf', 'SUBSURF')
    sub.levels = 1; sub.render_levels = 1
    apply_mod(pig, sub)
    target_verts = 125000
    dec = pig.modifiers.new('Decimate', 'DECIMATE')
    dec.decimate_type = 'COLLAPSE'
    dec.ratio = min(1.0, target_verts / max(1, len(pig.data.vertices)))
    dec.use_collapse_triangulate = True
    apply_mod(pig, dec)
    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.shade_smooth()
    print('Mesh after finishing:', len(pig.data.vertices), 'verts', f'{time.time()-t0:.1f}s', flush=True)

    me = pig.data
    nverts = len(me.vertices)
    co = np.empty(nverts*3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3).astype(np.float64)
    Xw, Yw, Zw = co[:, 0], co[:, 1], co[:, 2]
    X, Y, Z = Xw, Zw, -Yw

    C_SKIN = np.array(srgb_lin('#F3B5A4'))
    C_EAR = np.array(srgb_lin('#EE8598'))
    C_SNOUT = np.array(srgb_lin('#EE8B9D'))
    C_NOSTRIL = np.array(srgb_lin('#B6435E'))
    col = np.tile(C_SKIN, (nverts, 1))

    # Inner-ear pink by EXACT closest point on inner-surface triangles (zero bleed onto head skin)
    for suf in ('L', 'R'):
        v_sdf = INNER[f'v{suf}']
        f_idx = INNER[f'f{suf}']
        ab = INNER[f'ab{suf}']
        v_w = to_bl(v_sdf)
        A = v_w[f_idx[:, 0]]; B = v_w[f_idx[:, 1]]; C = v_w[f_idx[:, 2]]
        tN = np.cross(B - A, C - A)
        tN /= np.maximum(np.linalg.norm(tN, axis=1, keepdims=True), 1e-12)

        # Build native C++ BVH tree on inner surface triangles
        tree = BVHTree.FromPolygons(v_w.tolist(), f_idx.tolist(), all_triangles=True)

        cand = np.where(
            (np.abs(Xw) > 0.20) &
            (Zw > v_w[:, 2].min() - 0.06) & (Zw < v_w[:, 2].max() + 0.06) &
            (Yw > v_w[:, 1].min() - 0.08) & (Yw < v_w[:, 1].max() + 0.08)
        )[0]

        d_list, ti_list, loc_list = [], [], []
        for idx in cand:
            hit = tree.find_nearest((float(co[idx, 0]), float(co[idx, 1]), float(co[idx, 2])))
            if hit[0] is None:
                d_list.append(999.0); ti_list.append(0); loc_list.append(co[idx])
            else:
                loc_list.append(hit[0][:]); ti_list.append(int(hit[2])); d_list.append(float(hit[3]))
        q = co[cand]
        d_sheet = np.array(d_list)
        ti = np.array(ti_list)
        p_close = np.array(loc_list)

        n_tri = tN[ti]
        sgn = np.sign(Xw[cand])[:, None]
        flip = ((n_tri * sgn).sum(axis=1) < 0)[:, None]
        n_tri = np.where(flip, -n_tri, n_tri)
        off = ((q - p_close) * n_tri).sum(axis=1)

        # barycentric on triangle (1D row vectors -> zero broadcasting issues)
        pa = p_close - A[ti]
        v0 = B[ti] - A[ti]; v1 = C[ti] - A[ti]
        d00 = (v0*v0).sum(axis=1); d01 = (v0*v1).sum(axis=1); d11 = (v1*v1).sum(axis=1)
        d20 = (pa*v0).sum(axis=1); d21 = (pa*v1).sum(axis=1)
        den = np.maximum(d00*d11 - d01*d01, 1e-14)
        vb = (d11*d20 - d01*d21) / den
        wb = (d00*d21 - d01*d20) / den
        ub = 1.0 - vb - wb

        abA = ab[f_idx[:, 0]]; abB = ab[f_idx[:, 1]]; abC = ab[f_idx[:, 2]]
        a_hat = abA[ti, 0]*ub + abB[ti, 0]*vb + abC[ti, 0]*wb
        b_hat = abA[ti, 1]*ub + abB[ti, 1]*vb + abC[ti, 1]*wb

        w_near = 1.0 - sstep(0.008, 0.018, d_sheet)
        w_layer = sstep(-0.010, -0.001, off)
        # u_hat = along ear length (pink lining on hanging fold segment u in ~[0.45..0.85]), v_hat = across lining width
        rn = np.sqrt(((a_hat - 0.65)/0.20)**2 + (b_hat/0.62)**2)
        w_dom = 1.0 - sstep(0.72, 1.12, rn)
        w_in = w_near * w_layer * w_dom
        col[cand] = col[cand]*(1 - w_in[:, None]) + C_EAR*w_in[:, None]
        print(f'Ear {suf}: candidates={len(cand)}, pink verts={(w_in>0.05).sum()}, full pink={(w_in>0.8).sum()}', flush=True)

    # Snout pink oval
    sy = CFG['snout_y_sdf']
    snout_r = np.sqrt((X/0.292)**2 + ((Y - sy)/0.198)**2)
    w_front = sstep(CFG['snout_label_min_z_sdf'] - 0.04, CFG['snout_label_min_z_sdf'] + 0.02, Z)
    w_snout = (1.0 - sstep(0.86, 1.06, snout_r)) * w_front
    col = col*(1 - w_snout[:, None]) + C_SNOUT*w_snout[:, None]

    # Nostrils
    for sx in (-1, 1):
        rr = np.sqrt(((X - sx*CFG['nostril_x_sdf'])/CFG['nostril_rx'])**2 + ((Y - sy)/CFG['nostril_ry'])**2)
        w_in = (1.0 - sstep(0.72, 1.12, rr)) * (1.0 - sstep(CFG['nostril_max_z_sdf'] - 0.01, CFG['nostril_max_z_sdf'] + 0.03, Z))
        col = col*(1 - w_in[:, None]*0.85) + C_NOSTRIL*(w_in[:, None]*0.85)

    # Tail pink
    T_sdf = np.array(CFG['tail_pts_sdf'])
    TR = np.array(CFG['tail_rads'])
    T = to_bl(T_sdf)
    cand_t = np.where((Yw > 0.80) & (np.abs(Xw) < 0.32) & (Zw > 0.75) & (Zw < 1.28))[0]
    if len(cand_t):
        q = co[cand_t]
        best_ratio = np.full(len(cand_t), 1e9)
        for j in range(len(T)-1):
            a = T[j]; b = T[j+1]; ab_v = b - a
            t = np.clip(((q - a) @ ab_v) / max(float(np.dot(ab_v, ab_v)), 1e-12), 0.0, 1.0)
            proj = a[None, :] + t[:, None]*ab_v[None, :]
            dist = np.sqrt(((q - proj)**2).sum(axis=1))
            rloc = TR[j]*(1-t) + TR[j+1]*t
            best_ratio = np.minimum(best_ratio, dist / rloc)
        w_tail = 1.0 - sstep(0.98, 1.38, best_ratio)
        col[cand_t] = col[cand_t]*(1 - w_tail[:, None]) + C_SNOUT*w_tail[:, None]

    rgba = np.column_stack([col.astype(np.float32), np.ones(nverts, dtype=np.float32)])
    ca = me.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    ca.data.foreach_set('color', rgba.ravel())
    me.color_attributes.active_color = ca
    me.color_attributes.render_color_index = list(me.color_attributes).index(ca)

    mat = bpy.data.materials.new('Pig_VertexColor_PBR')
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (1.0, 1.0, 1.0, 1.0)
    bsdf.inputs['Roughness'].default_value = 0.50
    if 'Subsurface Weight' in bsdf.inputs:
        bsdf.inputs['Subsurface Weight'].default_value = 0.08
        bsdf.inputs['Subsurface Radius'].default_value = (1.0, 0.42, 0.35)
        bsdf.inputs['Subsurface Scale'].default_value = 0.08
    vc = nt.nodes.new('ShaderNodeVertexColor')
    vc.layer_name = 'Col'
    nt.links.new(vc.outputs['Color'], bsdf.inputs['Base Color'])
    pig.data.materials.clear()
    pig.data.materials.append(mat)

    emat = bpy.data.materials.new('Eye_BlackGloss')
    emat.use_nodes = True
    eb = emat.node_tree.nodes.get('Principled BSDF')
    eb.inputs['Base Color'].default_value = srgb_lin('#181022') + [1.0]
    eb.inputs['Roughness'].default_value = 0.06
    if 'Coat Weight' in eb.inputs:
        eb.inputs['Coat Weight'].default_value = 1.0
        eb.inputs['Coat Roughness'].default_value = 0.03

    eye_objs = []
    for idx, (ex, ey, ez) in enumerate(CFG['eye_centers_sdf']):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=CFG['eye_radius'], location=(ex, -ez, ey))
        eye = bpy.context.active_object
        eye.name = 'Eye_L' if idx == 0 else 'Eye_R'
        eye.data.materials.append(emat)
        for p in eye.data.polygons:
            p.use_smooth = True
        eye_objs.append(eye)

    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 48
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.resolution_x = 800
    scene.render.resolution_y = 800
    scene.render.resolution_percentage = 100
    scene.view_settings.view_transform = 'Standard'
    scene.view_settings.look = 'None'
    scene.view_settings.exposure = 0.0

    world = bpy.data.worlds.new('StudioWorld')
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    bg.inputs['Color'].default_value = srgb_lin('#F5F1FD') + [1.0]
    bg.inputs['Strength'].default_value = 1.0

    def area_light(name, loc, energy, size, color='#FFFFFF'):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy; ld.size = size; ld.color = srgb_lin(color)
        lo = bpy.data.objects.new(name, ld)
        scene.collection.objects.link(lo)
        lo.location = loc
        direction = Vector((0, 0, CFG['camera_target_height_sdf'])) - Vector(loc)
        lo.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        return lo

    area_light('KeySoftbox', (3.2, -5.2, 5.4), 280, 5.0, '#FFFFFF')
    area_light('FillSoftbox', (-4.4, -4.2, 3.2), 210, 5.5, '#FFF2EC')
    area_light('RimSoftbox', (0.0, 5.0, 5.0), 250, 4.5, '#F5EEFF')
    area_light('FrontBounce', (0.0, -6.5, 1.0), 130, 6.0, '#FFF6F2')

    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, -0.002))
    ground = bpy.context.active_object
    ground.name = 'StudioGround'
    gmat = bpy.data.materials.new('GroundMat')
    gmat.use_nodes = True
    gmat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = srgb_lin('#F5F1FD') + [1.0]
    gmat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9
    ground.data.materials.append(gmat)

    cam_data = bpy.data.cameras.new('PigCam')
    cam_data.type = 'ORTHO'
    cam = bpy.data.objects.new('PigCam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    th = CFG['camera_target_height_sdf']
    views = [
        ('front', (0, -7.0, th), (0, 0, th), CFG['camera_ortho_scale']),
        ('side', (7.0, 0, th), (0, 0, th), CFG['camera_ortho_scale']),
        ('back', (0, 7.0, th), (0, 0, th), CFG['camera_ortho_scale']),
        ('iso', (4.0, -5.2, 3.0), (0, -0.05, th), CFG['camera_ortho_scale']),
        ('iso-back', (-4.0, 5.2, 2.8), (0, 0, th), CFG['camera_ortho_scale']),
        ('ear-side-closeup', (7.0, 0, th), (0.55, -0.36, 1.56), 0.95),
    ]

    bpy.ops.wm.save_as_mainfile(filepath=str(D3 / 'pig-meme-sculpt.blend'))

    bpy.ops.object.select_all(action='DESELECT')
    pig.select_set(True)
    for eo in eye_objs:
        eo.select_set(True)
    bpy.context.view_layer.objects.active = pig
    kwargs = dict(
        filepath=str(D3 / 'pig-meme-model.glb'),
        export_format='GLB', use_selection=True, export_apply=True,
        export_yup=True, export_materials='EXPORT', export_vertex_color='ACTIVE',
    )
    try:
        bpy.ops.export_scene.gltf(**kwargs)
    except TypeError:
        kwargs.pop('export_vertex_color', None)
        bpy.ops.export_scene.gltf(**kwargs)

    gb = (D3 / 'pig-meme-model.glb').read_bytes()
    jlen = struct.unpack('<I', gb[12:16])[0]
    gj = json.loads(gb[20:20+jlen])
    prims = [p for m in gj.get('meshes', []) for p in m.get('primitives', [])]
    print('GLB KB:', (D3 / 'pig-meme-model.glb').stat().st_size // 1024, 'primitives:', len(prims), 'COLOR_0:', ['COLOR_0' in p.get('attributes', {}) for p in prims], flush=True)

    for name, loc, target, scale in views:
        cam.location = loc
        cam_data.ortho_scale = scale
        cam.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(D3 / f'blender-{name}.png')
        bpy.ops.render.render(write_still=True)
        print('Rendered:', name, flush=True)

    print(f'ALL DONE in {time.time()-t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
