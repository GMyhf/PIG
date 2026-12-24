"""Blender 5.2 v5: outward+up inner-normal ear cushions + smooth per-vertex colors (no UV bake) -> Cycles renders + GLB with COLOR_0."""
import json
import time
from pathlib import Path
import numpy as np
import bpy
from mathutils import Vector

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
CFG = json.loads((D3 / 'pig-config.json').read_text(encoding='utf-8'))
NPZ = np.load(D3 / 'ear-v5-frames.npz')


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


def to_bl_vec(arr):
    # SDF (x, y, z) -> Blender (x, -z, y)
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
    rem.mode = 'VOXEL'
    rem.voxel_size = 0.0075
    rem.use_smooth_shade = True
    apply_mod(pig, rem)

    sm = pig.modifiers.new('Smooth', 'SMOOTH')
    sm.factor = 0.5
    sm.iterations = 8
    apply_mod(pig, sm)

    sub = pig.modifiers.new('Subsurf', 'SUBSURF')
    sub.levels = 1
    sub.render_levels = 1
    apply_mod(pig, sub)

    target_verts = 125000
    ratio = min(1.0, target_verts / max(1, len(pig.data.vertices)))
    dec = pig.modifiers.new('Decimate', 'DECIMATE')
    dec.decimate_type = 'COLLAPSE'
    dec.ratio = ratio
    dec.use_collapse_triangulate = True
    apply_mod(pig, dec)

    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.shade_smooth()
    print('Mesh after finishing:', len(pig.data.vertices), 'verts', len(pig.data.polygons), 'polys', f'{time.time()-t0:.1f}s', flush=True)

    me = pig.data
    nverts = len(me.vertices)
    co = np.empty(nverts*3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3).astype(np.float64)
    Xw, Yw, Zw = co[:, 0], co[:, 1], co[:, 2]
    X, Y, Z = Xw, Zw, -Yw

    C_SKIN = np.array(srgb_lin('#F3B5A4'))
    C_BLUSH = np.array(srgb_lin('#EE95A4'))      # soft outer ear rosy blush
    C_EAR_IN = np.array(srgb_lin('#F08DA0'))     # soft inner pink
    C_EAR_DEEP = np.array(srgb_lin('#E6758B'))   # deeper rose at inner crease core
    C_SNOUT = np.array(srgb_lin('#EE8B9D'))
    C_NOSTRIL = np.array(srgb_lin('#B6435E'))

    col = np.tile(C_SKIN, (nverts, 1))

    # Ears: outer gradient rosy blush + inner pocket pink patch (smooth gradients, zero sawtooth)
    for suffix in ('L', 'R'):
        pos_w = to_bl_vec(NPZ[f'pos{suffix}'])
        n_w = to_bl_vec(NPZ[f'n{suffix}'])
        tu_w = to_bl_vec(NPZ[f'tu{suffix}'])
        tv_w = to_bl_vec(NPZ[f'tv{suffix}'])
        s_w = to_bl_vec(NPZ[f's{suffix}'])
        nu = len(pos_w)

        cand = np.where(
            (np.abs(co[:, 0]) > 0.25) &
            (co[:, 2] > pos_w[:, 2].min() - 0.25) & (co[:, 2] < pos_w[:, 2].max() + 0.25) &
            (co[:, 1] > pos_w[:, 1].min() - 0.25) & (co[:, 1] < pos_w[:, 1].max() + 0.25)
        )[0]
        q = co[cand]

        # Distance to spine for outer blush zone
        d2_sp = ((q[:, None, :] - s_w[None, :, :])**2).sum(axis=2)
        d_curve = np.sqrt(d2_sp.min(axis=1))
        w_zone = (1.0 - sstep(0.07, 0.16, d_curve)) * 0.04  # soft rosy blush on outer side & rim fading into skin
        col[cand] = col[cand]*(1 - w_zone[:, None]) + C_BLUSH*w_zone[:, None]

        # Inner pocket frame interpolation (top-4 nearest reference points)
        K = 4
        bd = np.full((len(q), K), 1e18)
        bi = np.zeros((len(q), K), dtype=np.int32)
        for si in range(nu):
            d2 = ((q - pos_w[si])**2).sum(axis=1)
            for row in np.where(d2 < bd[:, -1])[0]:
                j = K - 1
                while j > 0 and d2[row] < bd[row, j-1]:
                    bd[row, j] = bd[row, j-1]; bi[row, j] = bi[row, j-1]
                    j -= 1
                bd[row, j] = d2[row]; bi[row, j] = si
        wts = 1.0 / (bd + 1e-5)
        wts /= wts.sum(axis=1, keepdims=True)
        p_hat = (pos_w[bi] * wts[:, :, None]).sum(axis=1)
        n_hat = (n_w[bi] * wts[:, :, None]).sum(axis=1)
        n_hat /= np.linalg.norm(n_hat, axis=1, keepdims=True)
        tu_hat = (tu_w[bi] * wts[:, :, None]).sum(axis=1)
        tu_hat -= (tu_hat * n_hat).sum(axis=1, keepdims=True)*n_hat
        tu_hat /= np.linalg.norm(tu_hat, axis=1, keepdims=True)
        tv_hat = np.cross(n_hat, tu_hat)

        # also interpolate u parameter and local halfwidth along inner midline samples
        u_vals = np.linspace(0.0, 1.0, nu)
        w_arr = NPZ[f'w{suffix}']
        u_hat = (u_vals[bi] * wts).sum(axis=1)
        w_hat = (w_arr[bi] * wts).sum(axis=1)

        rel = q - p_hat
        off = (rel * n_hat).sum(axis=1)  # ~0 on inner surface, negative on outer back
        dv = (rel * tv_hat).sum(axis=1)

        # Pink ONLY on inner layer surface, inside u range [0.26..0.80] and inside 62% of local ear halfwidth
        w_side = sstep(-0.014, 0.006, off)
        w_u = sstep(0.22, 0.30, u_hat) * (1.0 - sstep(0.74, 0.82, u_hat))
        # soft rounded leaf boundary in width direction proportional to actual ear width
        vn = np.abs(dv) / np.maximum(w_hat*0.48, 0.018)
        w_v = 1.0 - sstep(0.72, 1.05, vn)
        w_in = w_side * w_u * w_v
        # gentle deeper rose toward inner fold center, softer pink toward feather
        r_norm = np.clip((1.0 - vn) + (u_hat - 0.5)*0.2, 0.0, 1.0)[:, None]
        c_inner_local = C_EAR_IN*(1.0 - 0.45*r_norm) + C_EAR_DEEP*(0.45*r_norm)
        col[cand] = col[cand]*(1 - w_in[:, None]) + c_inner_local*w_in[:, None]

    # Snout pink with smooth transition
    sy = CFG['snout_y_sdf']
    snout_r = np.sqrt((X/0.292)**2 + ((Y - sy)/0.198)**2)
    w_front = sstep(CFG['snout_label_min_z_sdf'] - 0.04, CFG['snout_label_min_z_sdf'] + 0.02, Z)
    w_snout = (1.0 - sstep(0.86, 1.06, snout_r)) * w_front
    col = col*(1 - w_snout[:, None]) + C_SNOUT*w_snout[:, None]

    # Nostril interior rose
    for sx in (-1, 1):
        rr = np.sqrt(((X - sx*CFG['nostril_x_sdf'])/CFG['nostril_rx'])**2 + ((Y - sy)/CFG['nostril_ry'])**2)
        w_in = (1.0 - sstep(0.72, 1.12, rr)) * (1.0 - sstep(CFG['nostril_max_z_sdf'] - 0.01, CFG['nostril_max_z_sdf'] + 0.03, Z))
        col = col*(1 - w_in[:, None]*0.85) + C_NOSTRIL*(w_in[:, None]*0.85)

    # Tail pink
    T_sdf = np.array(CFG['tail_pts_sdf'])
    TR = np.array(CFG['tail_rads'])
    T = to_bl_vec(T_sdf)
    cand_t = np.where((Yw > 0.80) & (np.abs(Xw) < 0.32) & (Zw > 0.75) & (Zw < 1.28))[0]
    if len(cand_t):
        q = co[cand_t]
        best_ratio = np.full(len(cand_t), 1e9)
        for j in range(len(T)-1):
            a = T[j]; b = T[j+1]; ab = b - a
            t = np.clip(((q - a) @ ab) / max(float(np.dot(ab, ab)), 1e-12), 0.0, 1.0)
            proj = a[None, :] + t[:, None]*ab[None, :]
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

    # Material driven by vertex color (renders smooth interpolated colors; glTF exports COLOR_0)
    mat = bpy.data.materials.new('Pig_VertexColor_PBR')
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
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
        ld.energy = energy
        ld.size = size
        ld.color = srgb_lin(color)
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
        ('ear-side-closeup', (7.0, 0, th), (0.65, -0.25, 1.55), 1.15),
    ]

    bpy.ops.wm.save_as_mainfile(filepath=str(D3 / 'pig-meme-sculpt.blend'))

    bpy.ops.object.select_all(action='DESELECT')
    pig.select_set(True)
    for eo in eye_objs:
        eo.select_set(True)
    bpy.context.view_layer.objects.active = pig
    gltf_kwargs = dict(
        filepath=str(D3 / 'pig-meme-model.glb'),
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_materials='EXPORT',
        export_vertex_color='ACTIVE',
    )
    try:
        bpy.ops.export_scene.gltf(**gltf_kwargs)
    except TypeError as e:
        print('gltf kw fallback:', e, flush=True)
        gltf_kwargs.pop('export_vertex_color', None)
        bpy.ops.export_scene.gltf(**gltf_kwargs)

    # Verify COLOR_0 inside GLB JSON chunk immediately
    import struct
    gb = (D3 / 'pig-meme-model.glb').read_bytes()
    jlen = struct.unpack('<I', gb[12:16])[0]
    gj = json.loads(gb[20:20+jlen])
    prims = [p for m in gj.get('meshes', []) for p in m.get('primitives', [])]
    has_vc = [ 'COLOR_0' in p.get('attributes', {}) for p in prims ]
    print('Exported GLB KB:', (D3 / 'pig-meme-model.glb').stat().st_size // 1024, 'primitives:', len(prims), 'has COLOR_0:', has_vc, flush=True)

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
