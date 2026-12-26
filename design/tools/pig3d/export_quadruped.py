"""Export the Blender rigid-joint rig to a GLB with separate playable clips.
Run with blender -b PIG-Quadruped.blend --python export_quadruped.py.
"""
import json
import struct
from pathlib import Path
import bpy
from mathutils import Matrix
import numpy as np

folder=Path(bpy.data.filepath).parent
clips=json.loads((folder/'clips.json').read_text())
scene=bpy.context.scene
rig=next(o for o in scene.objects if o.type=='ARMATURE')
bones=list(rig.pose.bones)
objects=sorted((o for o in scene.objects if o.type=='MESH'),key=lambda o:o.name)
doc={'asset':{'version':'2.0','generator':'PIG quadruped'},'scene':0,
     'scenes':[{'nodes':[0]}],'nodes':[{'name':'PIG','rotation':[-.70710678,0,0,.70710678],'children':[]}],
     'meshes':[],'materials':[],'animations':[],'accessors':[],'bufferViews':[]}
data=bytearray()


def accessor(array,kind,limits=False):
    ints=kind=='INDEX'
    a=np.ascontiguousarray(array,dtype='<u4' if ints else '<f4')
    part=dict(buffer=0,byteOffset=len(data),byteLength=a.nbytes)
    item=dict(bufferView=len(doc['bufferViews']),count=len(a),componentType=5125 if ints else 5126,
              type='SCALAR' if ints else kind)
    if limits:
        item.update(min=np.atleast_1d(a.min(axis=0)).tolist(),max=np.atleast_1d(a.max(axis=0)).tolist())
    data.extend(a.tobytes())
    doc['bufferViews'].append(part)
    doc['accessors'].append(item)
    return len(doc['accessors'])-1


mats={}
for m in bpy.data.materials:
    if not m.node_tree:
        continue
    bs=m.node_tree.nodes.get('Principled BSDF')
    if not bs:
        continue
    params=bs.inputs
    strength=params['Emission Strength'].default_value
    pbr=dict(baseColorFactor=list(params['Base Color'].default_value),
             roughnessFactor=params['Roughness'].default_value,
             metallicFactor=params['Metallic'].default_value)
    entry=dict(name=m.name,doubleSided=True,pbrMetallicRoughness=pbr)
    if strength:
        entry['emissiveFactor']=[min(1,v*strength) for v in params['Emission Color'].default_value[:3]]
    if m.name=='Core spectrum':
        entry['emissiveFactor']=[.025,.105,.4]
    mats[m.name]=len(doc['materials'])
    doc['materials'].append(entry)


def add(name,parent):
    idx=len(doc['nodes'])
    doc['nodes'].append(dict(name=name))
    doc['nodes'][parent].setdefault('children',[]).append(idx)
    return idx


bone_ids={}
for b in bones:
    bone_ids[b.name]=add(b.name,bone_ids[b.parent.name] if b.parent else 0)
animated={}
scene.frame_set(1)
for obj in objects:
    obj.hide_viewport=False
bpy.context.view_layer.update()
graph=bpy.context.evaluated_depsgraph_get()
for obj in objects:
    idx=add(obj.name,bone_ids[obj.parent_bone])
    node=doc['nodes'][idx]
    node['mesh']=len(doc['meshes'])
    if obj.animation_data:
        animated[idx]=obj
    if obj.location.length>0:
        node['translation']=list(obj.location)
    ev=obj.evaluated_get(graph)
    mesh=ev.to_mesh()
    mesh.calc_loop_triangles()
    positions=np.empty(len(mesh.vertices)*3,dtype=np.float32)
    mesh.vertices.foreach_get('co',positions)
    positions=positions.reshape((-1,3))
    normals=np.empty_like(positions)
    mesh.vertices.foreach_get('normal',normals.ravel())
    attrs={'POSITION':accessor(positions,'VEC3',True),'NORMAL':accessor(normals,'VEC3')}
    if mesh.materials[0].name=='Core spectrum':
        t=np.clip(positions[:,0]/.385+.5,0,1)
        colors=np.stack([np.interp(t,[0,.5,1],col) for col in
                         ([.36,.04,0],[.04,.27,.95],[1,1,1])],axis=1)
        attrs['COLOR_0']=accessor(colors,'VEC3')
    prim=[]
    for slot,m in enumerate(mesh.materials):
        triangles=[t.vertices[:] for t in mesh.loop_triangles if t.material_index==slot]
        if triangles:
            prim.append(dict(attributes=attrs,indices=accessor(np.array(triangles).ravel(),'INDEX'),
                             material=mats[m.name]))
    doc['meshes'].append(dict(name=obj.name,primitives=prim))
    ev.to_mesh_clear()


def transforms():
    rest={b.name:b.matrix@b.bone.matrix_local.inverted() for b in bones}
    for b in bones:
        local=rest[b.name]
        if b.parent:
            local=rest[b.parent.name].inverted()@local
        q=local.to_quaternion().normalized()
        yield (bone_ids[b.name],'translation'),list(local.translation)
        yield (bone_ids[b.name],'rotation'),[q.x,q.y,q.z,q.w]
    for idx,obj in animated.items():
        yield (idx,'scale'),[.00001]*3 if obj.hide_render else list(obj.scale)


scene.frame_set(1)
for (idx,path),values in transforms():
    doc['nodes'][idx][path]=values
for name,(start,end) in clips.items():
    anim=dict(name=name,samplers=[],channels=[])
    seq=list(range(start,end+1))
    seq.append(start if name not in ('lie','wake','roll') else end)
    times=accessor(np.arange(len(seq))/scene.render.fps,'SCALAR',True)
    samples={}
    for frame in seq:
        scene.frame_set(frame)
        for key,value in transforms():
            arr=samples.setdefault(key,[])
            if key[1]=='rotation' and arr and sum(a*b for a,b in zip(arr[-1],value))<0:
                value=[-x for x in value]
            arr.append(value)
    for (idx,path),values in samples.items():
        if np.max(np.abs(np.array(values)-doc['nodes'][idx][path]))<1e-6:
            continue
        kind='VEC4' if path=='rotation' else 'VEC3'
        interpolation='STEP' if path=='scale' and min(v[0] for v in values)<.001 else 'LINEAR'
        anim['channels'].append(dict(sampler=len(anim['samplers']),target=dict(node=idx,path=path)))
        anim['samplers'].append(dict(input=times,output=accessor(values,kind),interpolation=interpolation))
    doc['animations'].append(anim)
    print(name,len(anim['channels']),flush=True)
doc['buffers']=[dict(byteLength=len(data))]
head=json.dumps(doc,separators=(',',':'),allow_nan=False).encode()
head+=b' '*(-len(head)%4)
dest=folder/'PIG-Quadruped.glb'
with dest.open('wb') as f:
    f.write(struct.pack('<4sII',b'glTF',2,len(head)+len(data)+28))
    f.write(struct.pack('<I4s',len(head),b'JSON')+head)
    f.write(struct.pack('<I4s',len(data),b'BIN\x00')+data)
print(dest, dest.stat().st_size, flush=True)
