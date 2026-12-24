"""Blender 5.2 v2 finishing: body SDF mesh + folded shell ears -> voxel fusion -> materials (pink on inner layer only) -> Cycles renders -> .blend & .glb"""
import time
from pathlib import Path
import numpy as np
import bpy
from mathutils import Vector

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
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

    # Import all in SDF Y-up convention
    bpy.ops.wm.obj_import(filepath=str(D3 / 'pig-sdf-base.obj'), up_axis='Y', forward_axis='NEGATIVE_Z')
    bpy.ops.wm.obj_import(filepath=str(D3 / 'pig-ear-folded-L.obj'), up_axis='Y', forward_axis='NEGATIVE_Z')
    bpy.ops.wm.obj_import(filepath=str(D3 / 'pig-ear-folded-R.obj'), up_axis='Y', forward_axis='NEGATIVE_Z')
    objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    pig = objs[0]
    pig.name = 'PigSculpt'
    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.join()
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # Voxel fusion of body + folded ear shells into one continuous sculpt
    rem = pig.modifiers.new('VoxelRemesh', 'REMESH')
    rem.mode = 'VOXEL'
    rem.voxel_size = 0.0075
    rem.use_smooth_shade = True
    apply_mod(pig, rem)

    sm = pig.modifiers.new('Smooth', 'SMOOTH')
    sm.factor = 0.55
    sm.iterations = 10
    apply_mod(pig, sm)

    sub = pig.modifiers.new('Subsurf', 'SUBSURF')
    sub.levels = 1
    sub.render_levels = 1
    apply_mod(pig, sub)

    # decimate to target face count ~200k
    target_verts = 85000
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

    # Blender world coords: X = x_sdf, Y = -z_sdf (snout negative), Z = y_sdf (height)
    pig.data.update()
    polys = pig.data.polygons
    centers = np.empty(len(polys)*3, dtype=np.float32)
    polys.foreach_get('center', centers)
    centers = centers.reshape(-1, 3).astype(np.float64)
    Xw, Yw, Zw = centers[:, 0], centers[:, 1], centers[:, 2]
    # equivalent SDF coords for analytic regions:
    X = Xw
    Y = Zw
    Z = -Yw
    labels = np.zeros(len(polys), dtype=np.int32)

    # Inner-ear pink strictly on inner layer of folded shell (using known inner normal + (u,v) domain)
    for suffix, sx in [('L', -1), ('R', 1)]:
        pos_sdf = NPZ[f'pos{suffix}']
        n_sdf = NPZ[f'n{suffix}']
        u_arr = NPZ[f'u{suffix}']
        v_arr = NPZ[f'v{suffix}']
        # convert samples to Blender world
        pos_w = np.column_stack([pos_sdf[:, 0], -pos_sdf[:, 2], pos_sdf[:, 1]])
        n_w = np.column_stack([n_sdf[:, 0], -n_sdf[:, 2], n_sdf[:, 1]])

        cand = np.where((Xw*sx > 0.15) & (Zw > 1.05) & (Yw < 0.05) & (Yw > -0.80))[0]
        if len(cand) == 0:
            continue
        q = centers[cand]
        best_d2 = np.full(len(q), 1e18)
        best_i = np.zeros(len(q), dtype=np.int32)
        # chunked nearest sample search
        for start in range(0, len(pos_w), 1024):
            ps = pos_w[start:start+1024]
            d2 = ((q[:, None, :] - ps[None, :, :])**2).sum(axis=2)
            m = d2.min(axis=1)
            idx = d2.argmin(axis=1) + start
            better = m < best_d2
            best_d2[better] = m[better]
            best_i[better] = idx[better]
        rel = q - pos_w[best_i]
        off = (rel * n_w[best_i]).sum(axis=1)  # ~0 on inner surface, ~-2*half_h (-0.064) on outer surface
        uu = u_arr[best_i]
        vv = v_arr[best_i]
        dom = ((uu - 0.53)/0.32)**2 + (vv/0.64)**2 < 1.0
        inner = (off > -0.020) & dom
        labels[cand[inner]] = 2

    # Tail pink by curve distance only (never paints rump square)
    T_sdf = NPZ['tail_pts']; TR = NPZ['tail_rads']
    T = np.column_stack([T_sdf[:, 0], -T_sdf[:, 2], T_sdf[:, 1]])  # to Blender world
    pts_w = centers
    cand_t = np.where((Yw > 0.78) & (np.abs(Xw) < 0.28) & (Zw > 0.74) & (Zw < 1.20))[0]
    if len(cand_t):
        q = pts_w[cand_t]
        best_ratio = np.full(len(cand_t), 1e9)
        for j in range(len(T)-1):
            a = T[j]; b = T[j+1]; ab = b - a
            t = np.clip(((q - a) @ ab) / max(float(np.dot(ab, ab)), 1e-12), 0.0, 1.0)
            proj = a[None, :] + t[:, None]*ab[None, :]
            dist = np.sqrt(((q - proj)**2).sum(axis=1))
            rloc = TR[j]*(1-t) + TR[j+1]*t
            best_ratio = np.minimum(best_ratio, dist / rloc)
        labels[cand_t[best_ratio < 1.22]] = 4

    # Snout pink oval (SDF center y=0.86 -> Blender Z=0.86, front Z_sdf = -Yw > 0.96)
    snout_n = (X/0.29)**2 + ((Y - 0.86)/0.198)**2
    labels[(snout_n < 1.0) & (Z > 0.96)] = 1

    # Nostril interior bores (dark rose walls)
    for sx in (-1, 1):
        rr = ((X - sx*0.108)/0.049)**2 + ((Y - 0.86)/0.074)**2
        labels[(rr < 1.0) & (Z < 1.005) & (Z > 0.86)] = 3

    polys.foreach_set('material_index', labels)
    uniq, cnts = np.unique(labels, return_counts=True)
    print('Material label counts:', dict(zip(uniq.tolist(), cnts.tolist())), flush=True)

    # Glossy bead eyes (SDF y=1.16, x=+-0.36, front z_sdf~0.73 -> Blender (x, -0.73, 1.16))
    eye_objs = []
    for sx in (-1, 1):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=0.081, location=(sx*0.36, -0.728, 1.16))
        eye = bpy.context.active_object
        eye.name = 'Eye_L' if sx < 0 else 'Eye_R'
        eye.data.materials.append(mats[5])
        for p in eye.data.polygons:
            p.use_smooth = True
        eye_objs.append(eye)

    # Studio & Cycles render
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
    bg.inputs['Color'].default_value = srgb_lin('#FFF6F3')
    bg.inputs['Strength'].default_value = 0.55

    def area_light(name, loc, energy, size, color='#FFFFFF'):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy
        ld.size = size
        ld.color = srgb_lin(color)[:3]
        lo = bpy.data.objects.new(name, ld)
        scene.collection.objects.link(lo)
        lo.location = loc
        direction = Vector((0, 0, 0.92)) - Vector(loc)
        lo.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        return lo

    area_light('KeySoftbox', (3.0, -4.8, 5.2), 260, 5.0, '#FFFFFF')
    area_light('FillSoftbox', (-4.2, -4.0, 3.2), 200, 5.5, '#FFF2EC')
    area_light('RimSoftbox', (0.0, 4.5, 5.0), 240, 4.5, '#F5EEFF')
    area_light('FrontBounce', (0.0, -6.0, 1.0), 120, 6.0, '#FFF6F2')

    bpy.ops.mesh.primitive_plane_add(size=30, location=(0, 0, -0.002))
    ground = bpy.context.active_object
    ground.name = 'StudioGround'
    gmat = bpy.data.materials.new('GroundMat')
    gmat.use_nodes = True
    gmat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = srgb_lin('#F5F1FD')
    gmat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9
    ground.data.materials.append(gmat)

    cam_data = bpy.data.cameras.new('PigCam')
    cam_data.type = 'ORTHO'
    cam_data.ortho_scale = 2.30
    cam = bpy.data.objects.new('PigCam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    views = [
        ('front', (0, -6.0, 0.92), (0, 0, 0.92)),
        ('side', (6.0, 0, 0.92), (0, 0, 0.92)),
        ('back', (0, 6.0, 0.92), (0, 0, 0.92)),
        ('iso', (3.4, -4.6, 2.7), (0, 0, 0.92)),
        ('iso-back', (-3.4, 4.6, 2.6), (0, 0, 0.92)),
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
        cam.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(D3 / f'blender-{name}.png')
        bpy.ops.render.render(write_still=True)
        print('Rendered:', name, flush=True)

    print(f'ALL DONE in {time.time()-t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
