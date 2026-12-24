"""Blender 5.2 finishing pipeline for SDF pig base mesh.
Run: blender.exe -b --factory-startup --python blender_pig_finish.py
"""
import json
import math
import time
from pathlib import Path
import numpy as np
import bpy
from mathutils import Vector

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
BASE_OBJ = D3 / 'pig-sdf-base.obj'
LABEL_JSON = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d\label-data.json')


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

    # Import Y-up OBJ (snout +Z in SDF -> Blender -Y, height -> +Z)
    bpy.ops.wm.obj_import(filepath=str(BASE_OBJ), up_axis='Y', forward_axis='NEGATIVE_Z')
    pig = [o for o in bpy.context.selected_objects if o.type == 'MESH'][0]
    pig.name = 'PigBody'
    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # 1) Voxel Remesh -> Smooth -> Subsurf -> Decimate for clean continuous topology
    rem = pig.modifiers.new('VoxelRemesh', 'REMESH')
    rem.mode = 'VOXEL'
    rem.voxel_size = 0.0115
    rem.use_smooth_shade = True
    apply_mod(pig, rem)

    sm = pig.modifiers.new('Smooth', 'SMOOTH')
    sm.factor = 0.65
    sm.iterations = 10
    apply_mod(pig, sm)

    sub = pig.modifiers.new('Subsurf', 'SUBSURF')
    sub.levels = 1
    sub.render_levels = 1
    apply_mod(pig, sub)

    dec = pig.modifiers.new('Decimate', 'DECIMATE')
    dec.decimate_type = 'COLLAPSE'
    dec.ratio = 0.16
    dec.use_collapse_triangulate = True
    apply_mod(pig, dec)

    bpy.context.view_layer.objects.active = pig
    bpy.ops.object.shade_smooth()
    print('Mesh after finishing: verts', len(pig.data.vertices), 'polys', len(pig.data.polygons), f'{time.time()-t0:.1f}s', flush=True)

    # 2) Materials
    mats = [
        make_mat('Skin_CreamPink', '#F3B6A4', rough=0.50, sss=0.10),       # 0
        make_mat('Snout_RosyPink', '#EE8B9D', rough=0.42, sss=0.08),       # 1
        make_mat('InnerEar_Pink', '#EE8396', rough=0.46, sss=0.08),        # 2
        make_mat('Nostril_InnerRose', '#B6435E', rough=0.58, sss=0.0),     # 3
        make_mat('Tail_Pink', '#EE8B9D', rough=0.45, sss=0.06),            # 4
        make_mat('Eye_BlackGloss', '#181022', rough=0.06, sss=0.0, coat=1.0),  # 5
    ]
    for m in mats:
        pig.data.materials.append(m)

    # 3) Assign material indices per polygon center (convert Blender c -> SDF (x, y=c.z, z=-c.y))
    pig.data.update()
    polys = pig.data.polygons
    centers = np.empty(len(polys) * 3, dtype=np.float32)
    polys.foreach_get('center', centers)
    centers = centers.reshape(-1, 3)
    X = centers[:, 0].astype(np.float64)
    Y = centers[:, 2].astype(np.float64)
    Z = -centers[:, 1].astype(np.float64)
    labels = np.zeros(len(polys), dtype=np.int32)

    data = json.loads(LABEL_JSON.read_text())
    for sx, key in [(-1, 'earL'), (1, 'earR')]:
        ed = data[key]
        S = np.array(ed['S']); W = np.array(ed['W']); N = np.array(ed['N']); P = np.array(ed['p'])
        # nearest spine sample per face (only evaluate faces near this ear for speed)
        cand = np.where((X*sx > 0.25) & (Y > 0.85) & (Z > -0.1) & (Z < 0.6))[0]
        if len(cand) == 0:
            continue
        cx, cy, cz = X[cand], Y[cand], Z[cand]
        # (num_cand, 64)
        d2 = (cx[:, None] - S[None, :, 0])**2 + (cy[:, None] - S[None, :, 1])**2 + (cz[:, None] - S[None, :, 2])**2
        idx = d2.argmin(axis=1)
        px = cx - S[idx, 0]; py = cy - S[idx, 1]; pz = cz - S[idx, 2]
        lx = px*W[idx, 0] + py*W[idx, 1] + pz*W[idx, 2]
        ly = px*N[idx, 0] + py*N[idx, 1] + pz*N[idx, 2]
        w = P[idx, 0]; h = P[idx, 1]
        u = idx / (len(S) - 1)
        # compact inner fold pink pocket (leaves generous pale ear rim like reference)
        lx_n = lx / np.maximum(w, 0.02)
        inner = (ly > 0.40*h) & (np.abs(lx_n) < 0.60) & (u > 0.24) & (u < 0.76)
        labels[cand[inner]] = 2

    # tail pink by EXACT distance to tail curve segments (never paints rump skin squares)
    T = np.array(data['tail_pts']); TR = np.array(data['tail_rads'])
    pts = np.stack([X, Y, Z], axis=1)
    cand_t = np.where((Z < -0.76) & (np.abs(X) < 0.30) & (Y > 0.64) & (Y < 1.12))[0]
    if len(cand_t):
        q = pts[cand_t]
        best_ratio = np.full(len(cand_t), 1e9)
        for j in range(len(T)-1):
            a = T[j]; b = T[j+1]; ab = b - a
            t = np.clip(((q - a) @ ab) / max(np.dot(ab, ab), 1e-12), 0.0, 1.0)
            proj = a[None, :] + t[:, None]*ab[None, :]
            dist = np.sqrt(((q - proj)**2).sum(axis=1))
            rloc = TR[j]*(1-t) + TR[j+1]*t
            best_ratio = np.minimum(best_ratio, dist / rloc)
        labels[cand_t[best_ratio < 1.22]] = 4

    # snout pink oval on snout cap
    snout_n = (X/0.29)**2 + ((Y - 0.79)/0.198)**2
    labels[(snout_n < 1.0) & (Z > 0.94)] = 1

    # nostril inner walls (dark rose bores)
    for sx in (-1, 1):
        rr = ((X - sx*0.108)/0.049)**2 + ((Y - 0.79)/0.074)**2
        labels[(rr < 1.0) & (Z < 0.985) & (Z > 0.78)] = 3

    # --- Morphological majority smoothing on surface adjacency to remove jagged label teeth ---
    nloops = np.empty(len(polys), dtype=np.int32)
    pstarts = np.empty(len(polys), dtype=np.int32)
    polys.foreach_get('loop_total', nloops)
    polys.foreach_get('loop_start', pstarts)
    loops = pig.data.loops
    lv = np.empty(len(loops), dtype=np.int32)
    loops.foreach_get('vertex_index', lv)
    edge_faces = {}
    for fi in range(len(polys)):
        st = int(pstarts[fi]); cnt = int(nloops[fi])
        vs = lv[st:st+cnt]
        for k in range(cnt):
            a, b = int(vs[k]), int(vs[(k+1) % cnt])
            key = (a, b) if a < b else (b, a)
            if key in edge_faces:
                edge_faces[key].append(fi)
            else:
                edge_faces[key] = [fi]
    adj = [[] for _ in range(len(polys))]
    for fl in edge_faces.values():
        if len(fl) == 2:
            a, b = fl
            adj[a].append(b)
            adj[b].append(a)

    for target_lbl in (2, 1, 4):
        cur = labels.copy()
        for pass_i in range(3):
            nxt = cur.copy()
            for fi in range(len(polys)):
                nb = adj[fi]
                if not nb:
                    continue
                cnt = sum(1 for k in nb if cur[k] == target_lbl)
                if cur[fi] == target_lbl and cnt < len(nb)*0.34:
                    nxt[fi] = 0
                elif cur[fi] == 0 and cnt > len(nb)*0.66:
                    nxt[fi] = target_lbl
            # keep inner ear only within original ear zones (no migration onto head)
            cur = nxt
        labels[cur == target_lbl] = target_lbl

    polys.foreach_set('material_index', labels)

    # 4) Glossy bead eyes as smooth spheres
    eye_objs = []
    for sx in (-1, 1):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=0.081, location=(sx*0.36, -0.756, 1.09))
        eye = bpy.context.active_object
        eye.name = 'Eye_L' if sx < 0 else 'Eye_R'
        eye.data.materials.append(mats[5])
        for p in eye.data.polygons:
            p.use_smooth = True
        eye_objs.append(eye)

    # 5) Studio setup (soft vinyl product photography)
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
        direction = Vector((0, 0, 0.85)) - Vector(loc)
        lo.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        return lo

    # Blender front is -Y; big softboxes for creamy pastel shading with gentle wrap
    area_light('KeySoftbox', (3.0, -4.8, 5.2), 260, 5.0, '#FFFFFF')
    area_light('FillSoftbox', (-4.2, -4.0, 3.2), 200, 5.5, '#FFF2EC')
    area_light('RimSoftbox', (0.0, 4.5, 5.0), 240, 4.5, '#F5EEFF')
    area_light('FrontBounce', (0.0, -6.0, 1.0), 120, 6.0, '#FFF6F2')

    # Ground plane for contact shadows
    bpy.ops.mesh.primitive_plane_add(size=30, location=(0, 0, -0.002))
    ground = bpy.context.active_object
    ground.name = 'StudioGround'
    gmat = bpy.data.materials.new('GroundMat')
    gmat.use_nodes = True
    gmat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = srgb_lin('#F5F1FD')
    gmat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9
    ground.data.materials.append(gmat)

    # Orthographic cameras for matching three-view + isometric
    cam_data = bpy.data.cameras.new('PigCam')
    cam_data.type = 'ORTHO'
    cam_data.ortho_scale = 2.22
    cam_data.lens = 55
    cam = bpy.data.objects.new('PigCam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    views = [
        ('front', (0, -6.0, 0.88), (0, 0, 0.88), True),
        ('side', (6.0, 0, 0.88), (0, 0, 0.88), True),
        ('back', (0, 6.0, 0.88), (0, 0, 0.88), True),
        ('iso', (3.4, -4.6, 2.6), (0, 0, 0.88), True),
        ('iso-back', (-3.4, 4.6, 2.5), (0, 0, 0.88), True),
    ]

    # Save .blend project with full studio setup
    bpy.ops.wm.save_as_mainfile(filepath=str(D3 / 'pig-meme-sculpt.blend'))

    # Export GLB (only pig body & eyes; use selection)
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
    print('Exported Blender GLB:', (D3 / 'pig-meme-model.glb').stat().st_size // 1024, 'KB', flush=True)

    # Render 5 Cycles views
    for name, loc, target, ortho in views:
        cam.location = loc
        if not ortho:
            cam_data.type = 'PERSP'
        else:
            cam_data.type = 'ORTHO'
        direction = Vector(target) - Vector(loc)
        cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(D3 / f'blender-{name}.png')
        bpy.ops.render.render(write_still=True)
        print('Rendered view:', name, flush=True)

    print(f'ALL DONE in {time.time()-t0:.1f}s', flush=True)


if __name__ == '__main__':
    main()
