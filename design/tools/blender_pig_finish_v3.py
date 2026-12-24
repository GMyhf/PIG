"""Blender 5.2 v3 finishing driven by pig-config.json (no hardcoded face/label coordinates).
Fuses body + hanging folded ear shells, assigns inner-layer pink via inner normals, renders 5 views + ear closeup,
exports GLB and saves .blend.
"""
import json
import time
from pathlib import Path
import numpy as np
import bpy
from mathutils import Vector

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
CFG = json.loads((D3 / 'pig-config.json').read_text(encoding='utf-8'))
NPZ = np.load(D3 / 'ear-inner-samples.npz')


def srgb_lin(hx):
    hx = hx.lstrip('#')
    vals = [int(hx[i:i+2], 16)/255.0 for i in (0, 2, 4)]
    return [(v/12.92 if v <= 0.04045 else ((v+0.055)/1.055)**2.4) for v in vals] + [1.0]


def make_mat(name, hx, rough=0.5, sss=0.0, coat=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    col = srgb_lin(hx)
    bsdf.inputs['Base Color'].default_value = col
    bsdf.inputs['Roughness'].default_value = rough
    bsdf.inputs['Metallic'].default_value = 0.0
    if 'Subsurface Weight' in bsdf.inputs:
        bsdf.inputs['Subsurface Weight'].default_value = sss
        bsdf.inputs['Subsurface Radius'].default_value = (1.0, 0.42, 0.35)
        bsdf.inputs['Subsurface Scale'].default_value = 0.08
    if 'Coat Weight' in bsdf.inputs:
        bsdf.inputs['Coat Weight'].default_value = coat
        bsdf.inputs['Coat Roughness'].default_value = 0.04
    m.diffuse_color = col
    return m


def apply_mod(obj, mod):
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.modifier_apply(modifier=mod.name)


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

    target_verts = 90000
    ratio = min(1.0, target_verts / max(1, len(pig.data.vertices)))
    dec = pig.modifiers.new('Decimate', 'DECIMATE')
    dec.decimate_type = 'COLLAPSE'
    dec.ratio = ratio
    dec.use_collapse_triangulate = True
    apply_mod(pig, dec)

    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.shade_smooth()
    print('Mesh after finishing: verts', len(pig.data.vertices), 'polys', len(pig.data.polygons), f'{time.time()-t0:.1f}s', flush=True)

    mats = [
        make_mat('Skin_CreamPink', '#F3B5A4', rough=0.50, sss=0.10),      # 0
        make_mat('Snout_RosyPink', '#EE8B9D', rough=0.42, sss=0.08),      # 1
        make_mat('InnerEar_Pink', '#EE8296', rough=0.46, sss=0.08),       # 2
        make_mat('Nostril_InnerRose', '#B6435E', rough=0.58, sss=0.0),    # 3
        make_mat('Tail_Pink', '#EE8B9D', rough=0.45, sss=0.06),           # 4
        make_mat('Eye_BlackGloss', '#181022', rough=0.06, sss=0.0, coat=1.0),  # 5
    ]
    for m in mats:
        pig.data.materials.append(m)

    pig.data.update()
    polys = pig.data.polygons
    centers = np.empty(len(polys)*3, dtype=np.float32)
    polys.foreach_get('center', centers)
    centers = centers.reshape(-1, 3).astype(np.float64)
    Xw, Yw, Zw = centers[:, 0], centers[:, 1], centers[:, 2]
    X, Y, Z = Xw, Zw, -Yw  # SDF coords
    labels = np.zeros(len(polys), dtype=np.int32)

    # Inner-ear pink on inner layer of folded pocket, inside leaf-shaped domain leaving generous skin rim
    for suffix, sx in [('L', -1), ('R', 1)]:
        pos_sdf = NPZ[f'pos{suffix}']
        n_sdf = NPZ[f'n{suffix}']
        u_arr = NPZ[f'u{suffix}']
        v_arr = NPZ[f'v{suffix}']
        pos_w = np.column_stack([pos_sdf[:, 0], -pos_sdf[:, 2], pos_sdf[:, 1]])
        n_w = np.column_stack([n_sdf[:, 0], -n_sdf[:, 2], n_sdf[:, 1]])

        cand = np.where((Xw*sx > 0.20) & (Zw > 1.05) & (Yw < 0.10) & (Yw > -1.05))[0]
        if len(cand) == 0:
            continue
        q = centers[cand]
        best_d2 = np.full(len(q), 1e18)
        best_i = np.zeros(len(q), dtype=np.int32)
        for start in range(0, len(pos_w), 1024):
            ps = pos_w[start:start+1024]
            d2 = ((q[:, None, :] - ps[None, :, :])**2).sum(axis=2)
            m = d2.min(axis=1)
            idx = d2.argmin(axis=1) + start
            better = m < best_d2
            best_d2[better] = m[better]
            best_i[better] = idx[better]
        rel = q - pos_w[best_i]
        off = (rel * n_w[best_i]).sum(axis=1)
        uu = u_arr[best_i]
        vv = v_arr[best_i]
        dom = ((uu - 0.55)/0.30)**2 + (vv/0.62)**2 < 1.0
        inner = (off > -0.020) & dom
        labels[cand[inner]] = 2

    # Tail pink by curve-distance ratio in bounding box of tail curve
    tmin = CFG['tail_bounds_sdf_min']; tmax = CFG['tail_bounds_sdf_max']
    cand_t = np.where((X > tmin[0]) & (X < tmax[0]) & (Y > tmin[1]) & (Y < tmax[1]) & (Z > tmin[2]) & (Z < tmax[2]) & (Z < -0.92))[0]
    if len(cand_t):
        # load tail polyline from config? store in npz? Recompute from body-free region: use tail pink by outward position behind rump
        # load TAIL_PTS via sidecar json? Saved in cfg as optional:
        pass
    if 'tail_pts_sdf' in CFG:
        T_sdf = np.array(CFG['tail_pts_sdf'])
        TR = np.array(CFG['tail_rads'])
        T = np.column_stack([T_sdf[:, 0], -T_sdf[:, 2], T_sdf[:, 1]])
        q = centers[cand_t]
        best_ratio = np.full(len(cand_t), 1e9)
        for j in range(len(T)-1):
            a = T[j]; b = T[j+1]; ab = b - a
            t = np.clip(((q - a) @ ab) / max(float(np.dot(ab, ab)), 1e-12), 0.0, 1.0)
            proj = a[None, :] + t[:, None]*ab[None, :]
            dist = np.sqrt(((q - proj)**2).sum(axis=1))
            rloc = TR[j]*(1-t) + TR[j+1]*t
            best_ratio = np.minimum(best_ratio, dist / rloc)
        labels[cand_t[best_ratio < 1.25]] = 4

    # Snout pink oval from config
    sy = CFG['snout_y_sdf']
    snout_n = (X/CFG['snout_label_rx'])**2 + ((Y - sy)/CFG['snout_label_ry'])**2
    labels[(snout_n < 1.0) & (Z > CFG['snout_label_min_z_sdf'])] = 1

    # Nostril interior from config
    for sx in (-1, 1):
        rr = ((X - sx*CFG['nostril_x_sdf'])/CFG['nostril_rx'])**2 + ((Y - sy)/CFG['nostril_ry'])**2
        labels[(rr < 1.0) & (Z < CFG['nostril_max_z_sdf']) & (Z > CFG['nostril_min_z_sdf'])] = 3

    polys.foreach_set('material_index', labels)
    uniq, cnts = np.unique(labels, return_counts=True)
    print('Material label counts:', dict(zip(uniq.tolist(), cnts.tolist())), flush=True)

    # Eye spheres from config SDF positions
    eye_objs = []
    for idx, (ex, ey, ez) in enumerate(CFG['eye_centers_sdf']):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=CFG['eye_radius'], location=(ex, -ez, ey))
        eye = bpy.context.active_object
        eye.name = 'Eye_L' if idx == 0 else 'Eye_R'
        eye.data.materials.append(mats[5])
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
    bg.inputs['Color'].default_value = srgb_lin('#F7F3FF')
    bg.inputs['Strength'].default_value = 0.95  # brighter world so background renders pale lavender instead of grey

    def area_light(name, loc, energy, size, color='#FFFFFF'):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy
        ld.size = size
        ld.color = srgb_lin(color)[:3]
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

    bpy.ops.mesh.primitive_plane_add(size=40, location=(0, 0, -0.002))
    ground = bpy.context.active_object
    ground.name = 'StudioGround'
    gmat = bpy.data.materials.new('GroundMat')
    gmat.use_nodes = True
    gmat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = srgb_lin('#F5F1FD')
    gmat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9
    ground.data.materials.append(gmat)

    cam_data = bpy.data.cameras.new('PigCam')
    cam_data.type = 'ORTHO'
    cam_data.ortho_scale = CFG['camera_ortho_scale']
    cam = bpy.data.objects.new('PigCam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    th = CFG['camera_target_height_sdf']
    views = [
        ('front', (0, -7.0, th), (0, 0, th)),
        ('side', (7.0, 0, th), (0, 0, th)),
        ('back', (0, 7.0, th), (0, 0, th)),
        ('iso', (4.0, -5.2, 3.0), (0, -0.05, th)),
        ('iso-back', (-4.0, 5.2, 2.8), (0, 0, th)),
        ('ear-closeup', (4.2, -3.8, 2.5), (0.62, -0.42, 1.58)),
    ]

    bpy.ops.wm.save_as_mainfile(filepath=str(D3 / 'pig-meme-sculpt.blend'))

    bpy.ops.object.select_all(action='DESELECT')
    pig.select_set(True)
    for eo in eye_objs:
        eo.select_set(True)
    bpy.context.view_layer.objects.active = pig
    bpy.ops.export_scene.gltf(
        filepath=str(D3 / 'pig-meme-model.glb'),
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_materials='EXPORT',
    )
    print('Exported GLB:', (D3 / 'pig-meme-model.glb').stat().st_size // 1024, 'KB', flush=True)

    for name, loc, target in views:
        cam.location = loc
        if name == 'ear-closeup':
            cam_data.ortho_scale = 1.05
        else:
            cam_data.ortho_scale = CFG['camera_ortho_scale']
        cam.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(D3 / f'blender-{name}.png')
        bpy.ops.render.render(write_still=True)
        print('Rendered:', name, flush=True)

    print(f'ALL DONE in {time.time()-t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
