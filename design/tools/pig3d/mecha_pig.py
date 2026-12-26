"""PIG quadruped. Build an editable, articulated robot from a clean scene.
Blender space: +X right, -Y forward, +Z up. All dimensions in scene units.
No imported meshes or external textures. Run via scripts/render-pig3d-mecha.py.
"""
import argparse
import json
import math
import os
import sys
from math import pi, sin, cos, sqrt, atan2, acos, radians as deg
from pathlib import Path

import bpy
from mathutils import Vector as V, Matrix
from bpy_extras.object_utils import world_to_camera_view

ROOT = Path(__file__).resolve().parents[2] / 'assets/pig3d'
parser = argparse.ArgumentParser()
for flag, default in [('mode', 'still'), ('pose', 'rest'), ('skin', 'a'), ('ear', 'fold'),
                      ('tag', 'rest'), ('outdir', ''), ('meta-key', ''), ('anims', '')]:
    parser.add_argument('--' + flag, default=default)
parser.add_argument('--res', type=int, default=512)
parser.add_argument('--samples', type=int, default=8)
parser.add_argument('--az', type=float, default=10)
parser.add_argument('--phase', type=float, default=0.0)
parser.add_argument('--resume', action='store_true')
args = parser.parse_args(sys.argv[sys.argv.index('--')+1:])
out = Path(args.outdir) if args.outdir else ROOT / 'preview'
out.mkdir(exist_ok=True, parents=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
tau = 2 * pi
X, Y, Z = V((1,0,0)), V((0,1,0)), V((0,0,1))
F = -Y
head = V((0, -.58, 1.385))
trunk = V((0, .49, 1.076))
ear_roots = {}
hips = {}
rig = bpy.data.objects.new('PIG | Quadruped', bpy.data.armatures.new('PIG_Skeleton'))
sc.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
rig.select_set(True)
bpy.ops.object.mode_set(mode='EDIT')


def bone(name, pivot, parent=None, length=.18):
    b = rig.data.edit_bones.new(name)
    b.head, b.tail = pivot, V(pivot) + length*Z
    if parent:
        b.parent = rig.data.edit_bones[parent]


bone('body', (0,.04,1), length=.46)
bone('head', head+V((0,.35,-.22)), 'body', .38)
bone('muzzle', (0,-1.31,1.235), 'head')
bone('tail', (0,1.45,1.04), 'body')
for side in (-1, 1):
    suffix = 'L' if side>0 else 'R'
    ear_roots[suffix] = V((side*.60,-.47,1.958))
    bone('ear.'+suffix, ear_roots[suffix], 'head', .26)
    for fore in (True, False):
        key = ('F' if fore else 'H')+suffix
        p = V((side*.514, -.473 if fore else .953, .818))
        hips[key] = p
        bone('upper.'+key, p, 'body')
        bone('lower.'+key, p-.344*Z, 'upper.'+key)
        bone('hoof.'+key, p-.636*Z, 'lower.'+key)
bpy.ops.object.mode_set(mode='POSE')
for b in rig.pose.bones:
    b.rotation_mode='XYZ'
bpy.ops.object.mode_set(mode='OBJECT')
rig.show_in_front = False
rig.data.display_type = 'STICK'
groups = {}
for name in ['01 Face', '02 Armor', '03 Ears', '04 Chassis', '05 Limbs', '06 Equipment']:
    c = bpy.data.collections.new(name)
    sc.collection.children.link(c)
    groups[name[:2]] = c
group = '01'


def rgb(h):
    def linear(n):
        x = n / 255
        return x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4
    return (*[linear(int(h[i:i+2],16)) for i in (0,2,4)],1)


def mat(name, color, rough=.32, metal=0, coat=0, glow=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.diffuse_color = rgb(color)
    bs = m.node_tree.nodes.get('Principled BSDF')
    for k, value in [('Base Color',rgb(color)),('Roughness',rough),('Metallic',metal),
                     ('Coat Weight',coat),('Coat Roughness',.13),('Emission Color',rgb(color)),
                     ('Emission Strength',glow)]:
        bs.inputs[k].default_value=value
    return m


ivory=mat('Pearl enamel','F2F6FF',.255,.14,.42)
ceramic=mat('Porcelain','CFDEF4',.28,.22,.36)
gasket=mat('Soft graphite','212640',.46,.11)
titanium=mat('Blue titanium','627694',.255,.73,.15)
teal=mat('Anodized jade','00A59E',.225,.47,.55)
glass=mat('Midnight sapphire visor','141834',.235,.19,.24)
glass.node_tree.nodes.get('Principled BSDF').inputs['Specular IOR Level'].default_value=.24
pink=mat('Rose silicone','FF7D9B',.38,0,.24)
lightpink=mat('Blush enamel','FFB3C6',.27,.05,.3)
nostril=mat('Recess','702749',.52)
iris=mat('Ice optics','62EFFF',.19,.05,.48,3.0)
halo=mat('Turquoise light guide','1CEFD8',.21,.11,.26,1.5)
cheek=mat('Rose diodes','FF608C',.31,0,.19,1.25)
purple=mat('Indigo glass frame','422B8C',.26,.5,.45)
black=mat('Deep vent','080F23',.48)
screen=mat('Core spectrum','FFFFFF',.18,.12,.42,1.05)
nodes=screen.node_tree.nodes
tex=nodes.new('ShaderNodeTexCoord')
split=nodes.new('ShaderNodeSeparateXYZ')
ramp=nodes.new('ShaderNodeValToRGB')
ramp.color_ramp.elements[0].color=rgb('8533FF')
ramp.color_ramp.elements[1].color=rgb('00EFEC')
ramp.color_ramp.elements.new(.47).color=rgb('356DFF')
link=screen.node_tree.links.new
link(tex.outputs['Generated'],split.inputs[0])
link(split.outputs['X'],ramp.inputs['Fac'])
for key in ('Base Color','Emission Color'):
    link(ramp.outputs['Color'],nodes.get('Principled BSDF').inputs[key])

# Second skin palette: skin a = 机械小猪（冷白珍珠 + 青绿阳极氧化），skin b = 白团子小猪（暖奶白珍珠 + 蜜桃粉甲带与灯环）
def recolor_mat(m, hx, glow=None):
    c = rgb(hx)
    m.diffuse_color = c
    bs = m.node_tree.nodes.get('Principled BSDF')
    if bs is not None:
        bs.inputs['Base Color'].default_value = c
        if glow is not None:
            bs.inputs['Emission Color'].default_value = c
            bs.inputs['Emission Strength'].default_value = glow

if args.skin == 'b':
    recolor_mat(ivory, 'FFF1EA')        # 暖奶白珍珠主甲
    recolor_mat(ceramic, 'FFD9E5')      # 蜜桃淡粉辅甲片
    recolor_mat(teal, 'FF85AA')         # 蜜桃粉阳极氧化装饰环与甲带
    recolor_mat(halo, 'FF5E9E', 1.55)   # 暖粉发光灯环
    recolor_mat(purple, 'B53E96')       # 玫瑰紫冠板金属框
    recolor_mat(iris, 'FFD7EE', 2.8)    # 暖粉白 LED 眼光学色
    recolor_mat(cheek, 'FF4F92', 1.35)  # 蜜桃腮红灯
    _els = list(ramp.color_ramp.elements)
    # elements auto-sorted by position: 0.0 / 0.47 / 1.0
    _els[0].color = rgb('FF4FA3')
    _els[1].color = rgb('FF8A7B')
    _els[2].color = rgb('B968FF')


# Mesh coordinates are in bind space. Rigid parts follow a single joint without
# skinning distortion. An object can be detached or edited independently.
def mesh(name, verts, faces, material, joint='body', bevel=0, smooth=True):
    geo=bpy.data.meshes.new(name)
    geo.from_pydata(verts, [], faces)
    geo.update()
    obj=bpy.data.objects.new(name,geo)
    groups[group].objects.link(obj)
    geo.materials.append(material)
    for poly in geo.polygons:
        poly.use_smooth=smooth
    if bevel:
        mod=obj.modifiers.new('Machined edges','BEVEL')
        mod.width=bevel
        mod.segments=3
        mod.limit_method='ANGLE'
        obj.modifiers.new('Weighted normals','WEIGHTED_NORMAL')
    obj.parent=rig
    obj.parent_type='BONE'
    obj.parent_bone=joint
    rest=rig.data.bones[joint]
    obj.matrix_parent_inverse=(rest.matrix_local @ Matrix.Translation((0,rest.length,0))).inverted()
    return obj


def rows(name, profile, material, joint, closed=False, caps=False, bevel=0):
    n=len(profile[0])
    v=[p for ring in profile for p in ring]
    faces=[]
    for j in range(len(profile)-1+int(closed)):
        base, nxt=j*n,(j+1)%len(profile)*n
        for i in range(n):
            k=(i+1)%n
            faces.append((base+i,base+k,nxt+k,nxt+i))
    if caps:
        faces.extend([tuple(reversed(range(n))),tuple(range(len(v)-n,len(v)))])
    return mesh(name,v,faces,material,joint,bevel)


def oval(a, power=2):
    c,s=cos(a),sin(a)
    r=(abs(c)**power+abs(s)**power)**(-1/power)
    return r*c,r*s


def ell(name,center,scale,material,joint='body',power=2,axes=(X,Y,Z),n=40):
    rings=[]
    for j in range(21):
        t=pi*(.0001+.9998*j/20)
        r,z=oval(t-pi/2,power)
        rings.append([V(center)+axes[2]*(scale[2]*z)+r*(axes[0]*(scale[0]*x)+axes[1]*(scale[1]*y))
                      for x,y in [oval(tau*i/n,power) for i in range(n)]])
    return rows(name,rings,material,joint,caps=True)


def basis(normal):
    w=V(normal).normalized()
    u=(Z if abs(w.z)<.94 else Y).cross(w).normalized()
    return u,w.cross(u),w


def dial(name,center,normal,profile,material,joint='body',n=48):
    u,v,w=basis(normal)
    rings=[[V(center)+z*w+r*(cos(tau*i/n)*u+sin(tau*i/n)*v) for i in range(n)]
           for r,z in profile]
    return rows(name,rings,material,joint,closed=True)


def disc(name,c,n,r,h,material,joint='body',b=.012):
    b=min(b,h*.38,r*.3)
    return dial(name,c,n,[(.0001,-h/2),(r-b,-h/2),(r,-h/2+b),(r,h/2-b),(r-b,h/2),(.0001,h/2)],material,joint)


def torus(name,c,n,r,b,material,joint='body'):
    return dial(name,c,n,[(r+b*cos(tau*j/12),b*sin(tau*j/12)) for j in range(12)],material,joint)


def pipe(name,points,r,material,joint='body',n=12):
    rings=[]
    last=None
    for i,p in enumerate(points):
        t=(V(points[min(i+1,len(points)-1)])-V(points[max(i-1,0)])).normalized()
        u=basis(t)[0] if last is None else (last-last.dot(t)*t).normalized()
        v=t.cross(u)
        last=u
        radius=r[i] if isinstance(r,list) else r
        rings.append([V(p)+radius*(cos(tau*k/n)*u+sin(tau*k/n)*v) for k in range(n)])
    return rows(name,rings,material,joint,caps=True)


def panel(name,center,normal,size,corner,depth,material,joint,angle=0,bevel=.005):
    u,v,w=basis(normal)
    u,v=u*cos(angle)+v*sin(angle),v*cos(angle)-u*sin(angle)
    x,y=size[0]/2,size[1]/2
    k=corner
    xy=[(-x+k,-y),(x-k,-y),(x,-y+k),(x,y-k),(x-k,y),(-x+k,y),(-x,y-k),(-x,-y+k)]
    rings=[[V(center)+u*a+v*b+w*z for a,b in xy] for z in (-depth/2,depth/2)]
    return rows(name,rings,material,joint,caps=True,bevel=bevel)


def spindle(name,center,profile,material,joint,power=2.55):
    return rows(name,[[V(center)+V((a*rx,b*ry,z)) for a,b in [oval(tau*i/40,power) for i in range(40)]]
        for z,rx,ry in profile],material,joint,caps=True)

# Continuous, individually lofted helmet shells. The vertical radius is
# asymmetric to leave more room under the crown than under the jaw.
group='02'
def skull(t,a,offset=0):
    x,z=oval(a,2.52)
    r=sin(t)
    return head+V((x*r*(1.01+offset),-cos(t)*(.79+offset),z*r*((.845 if z>0 else .65)+offset)))


def shell(name,profile,material):
    return rows(name,[[skull(t,-tau*i/112,delta) for i in range(112)]
                      for t,delta in profile],material,'head')


shell('Porcelain helmet | front',[(.955,-.058),(.954,.004),(.971,.023),(.994,.032)]+
      [(1.01+i*.529/18,.032) for i in range(19)]+[(1.551,.022),(1.558,-.022)],ivory)
shell('Shell gasket',[(1.537,0),(1.61,0)],gasket)
shell('Shell seam',[(1.562,.006),(1.57,.014),(1.585,.014),(1.59,.006)],teal)
shell('Porcelain helmet | rear',[(1.59,0),(1.604,.023)]+
      [(1.62+i*(pi-1.6201)/34,.026) for i in range(35)],ceramic)
shell('Lens retaining lip',[(.887,-.02),(.889,.018),(.904,.032),(.931,.034),(.953,.016),(.966,-.021)],teal)
shell('Face gasket',[(.856,-.024),(.859,.009),(.879,.019),(.899,.018),(.905,-.02)],gasket)
group='01'
visor=shell('Panoramic faceplate',[(.00001+i*.878/34,.006) for i in range(35)],glass)


def lens(x,h,offset=0):
    r=((abs(x)/1.016)**2.52+(abs(h)/(.851 if h>0 else .656))**2.52)**(1/2.52)
    return head+V((x,-.796*sqrt(max(0,1-r*r))-offset,h))


eyes={}
for s in (-1,1):
    x=.355*s
    n=V((s*.285,-1,.145)).normalized()
    axes=basis(n)
    eye=ell('Optic '+str(s),lens(x,.148,.009),(.058,.111,.025),iris,'head',2.65,axes)
    # Recenter mesh data so the lid closes vertically around the eye.
    pivot=lens(x,.148,.009)
    eye.data.transform(Matrix.Translation(-pivot))
    eye.location=pivot
    eyes[s]={'open':eye}
    for mode,sign in [('joy',1),('closed',-1)]:
        pts=[]
        for i in range(25):
            u=i/12-1
            pts.append(lens(x+.098*u,.14+sign*(.05-.084*u*u),.014))
        eyes[s][mode]=pipe(mode+' '+str(s),pts,[.009+.021*sin(pi*i/24)**.46 for i in range(25)],iris,'head')
    for j in range(2):
        p=lens(s*(.457+.066*j),-.043,.009)
        ell('Cheek tick',p,(.020,.037,.013),cheek,'head',2.2,
            (axes[0]*.93+axes[1]*.36,axes[1]*.93-axes[0]*.36,axes[2]),24)

# Two real, recessed elliptical air intakes with a soft surround and inner
# walls. The front is built as two annular patches meeting at the centre.
mz=V((0,-1.359,1.231))
def snout_loop(rx,rz,depth):
    return [mz+V((rx*x,-depth,rz*z)) for x,z in [oval(tau*i/96,2.26) for i in range(96)]]


rows('Muzzle | flexible seal',[snout_loop(*p) for p in [(.275,.183,-.124),(.363,.242,-.045),(.359,.234,-.005),(.326,.208,.016)]],gasket,'muzzle')
rows('Muzzle | porcelain flange',[snout_loop(*p) for p in [(.34,.22,-.018),(.354,.230,-.004),(.354,.228,.014),(.331,.215,.042)]],lightpink,'muzzle')
rows('Snout | cushion',[snout_loop(*p) for p in [(.311,.195,.004),(.337,.218,.034),(.328,.215,.074),(.309,.204,.111),(.278,.182,.134),(.270,.174,.134)]],pink,'muzzle')
for s in (-1,1):
    def aperture(rx,rz,d):
        return [mz+V((s*(.113+rx*cos(tau*i/64)),-d,rz*sin(tau*i/64))) for i in range(64)]
    boundary=[]
    for i in range(64):
        a=tau*i/64
        lo,hi=0.,.6
        for _ in range(20):
            r=(lo+hi)*.5
            x,z=.113+cos(a)*r,sin(a)*r
            if x<0 or (x/.271)**2.26+(abs(z)/.175)**2.26>1:
                hi=r
            else:
                lo=r
        boundary.append(mz+V((s*max(0,x),-.136,z)))
    def patch(name,loops,material):
        return rows(name,[loop if s>0 else loop[::-1] for loop in loops],material,'muzzle')
    patch('Snout | sculpted rim',[boundary,aperture(.081,.108,.141),aperture(.061,.088,.141),
              aperture(.052,.076,.13),aperture(.049,.073,.115)],pink)
    patch('Intake | inner wall',[aperture(.049,.073,.115),aperture(.045,.068,.055),aperture(.0001,.0001,.052)],nostril)

# Raised cut-glass forehead module: independent frame, emissive glass and
# bonded tracer details. Project the same four local corners for the player.
group='02'
normal=V((0,-.58,.815)).normalized()
crown=skull(1.105,pi/2,.034)
panel('Crown seat',crown-.009*normal,normal,(.494,.163),.047,.072,gasket,'head',bevel=.012)
panel('Crown | indigo bevel',crown+.029*normal,normal,(.459,.146),.039,.037,purple,'head',bevel=.009)
glass_c=crown+.048*normal
panel('Crown | spectrum',glass_c,normal,(.385,.093),.024,.009,screen,'head',bevel=.002)
u,v,w=basis(normal)
corners=[glass_c+w*.0045+u*x+v*y for x,y in [(-.1925,.0465),(.1925,.0465),(.1925,-.0465),(-.1925,-.0465)]]
for s in (-1,1):
    for k in (0,1):
        points=[skull(1.112+k*.061,pi/2+s*(.31+.014*j),.037) for j in range(12-3*k)]
        pipe('Helmet | tracer',points,.010,teal,'head')
    for i in range(3):
        pipe('Temple | grille',[skull(1.195+.075*i,pi/2+s*(1.78+.016*k),.033) for k in range(11)],.014,gasket,'head')
    axis=V((s,-.23,.02)).normalized()
    base=head+V((s*.973,-.125,-.034))
    disc('Receiver | rubber',base,axis,.277,.142,gasket,'head',.035)
    disc('Receiver | alloy',base+.069*axis,axis,.249,.067,titanium,'head')
    disc('Receiver | housing',base+.095*axis,axis,.224,.086,ivory,'head',.023)
    torus('Receiver | halo',base+.142*axis,axis,.162,.020,halo,'head')
    disc('Receiver | hub',base+.141*axis,axis,.133,.04,teal,'head')
    disc('Receiver | cap',base+.16*axis,axis,.082,.024,ceramic,'head')
    for k in range(3):
        a=k*tau/3
        uu,vv,_=basis(axis)
        disc('Receiver | fastener',base+.132*axis+.207*(uu*cos(a)+vv*sin(a)),axis,.015,.018,gasket,'head',.004)

# A rolled, cupped ear, lofted along a drooping cubic spine. The pink inner
# lamina is part of this mesh, with a rounded white perimeter and soft tip.
group='03'
for tag,p in ear_roots.items():
    s=1 if tag=='L' else -1
    joint='ear.'+tag
    ell('Ear socket '+tag,p,(.182,.189,.122),teal,'head')
    def spine(t):
        return p+V((s*(.43*t+.10*sin(pi*t)), -.06*t-.31*t*t, .39*sin(pi*t)**.88-.072*t))
    rings=[]
    for i in range(41):
        t=i/40
        tangent=(spine(min(1,t+.001))-spine(max(0,t-.001))).normalized()
        broad=V((s*.88,.46,0))
        across=(broad-tangent*max(-1,min(1,broad.dot(tangent)))).normalized()
        # Parallel transport around the fold to keep the triangular lobe soft.
        if i:
            across=(last-tangent*last.dot(tangent)).normalized()
        last=across
        front=across.cross(tangent).normalized()*s
        width=(.12+.136*sin(pi*t)**.66)*(1-t**3.5)**.56+.018
        depth=.068*(1-t**4)**.55+.014
        ring=[]
        for j in range(48):
            a=tau*j/48
            x=cos(a)
            cup=.048*max(0,1-x*x)*sin(pi*t)
            ring.append(spine(t)+across*(x*width)+front*(depth*sin(a)-cup))
        rings.append(ring if s<0 else ring[::-1])
    ear=rows('Folded ear '+tag,rings,ivory,joint,caps=True)
    ear.data.materials.append(lightpink)
    ear.data.materials.append(pink)
    for f in ear.data.polygons:
        i,j=divmod(f.index,48)
        t=(i+.5)/40
        j=46-j if s>0 else j
        a=tau*(j+.5)/48
        if .18<t<.94 and sin(a)>.46:
            f.material_index=2 if sin(a)>.70 and .26<t<.87 else 1

# Shoulder yoke, segmented barrel and articulated rear power assembly.
group='04'
ell('Flexible chassis',trunk,(.753,1.028,.696),gasket,power=2.24,n=64)


def barrel(name,profile,material):
    rings=[]
    for y,r in profile:
        rings.append([trunk+V((x*r*.81,y,z*r*.756)) for x,z in
                      [oval(-tau*i/72,2.3) for i in range(72)]])
    return rows(name,rings,material,'body')


def section(name,a,b,add,material):
    profile=[]
    for i in range(22):
        t=i/21
        y=a+(b-a)*t
        r=(max(0,1-abs(y/1.075)**2.3))**(1/2.3)
        profile.append((y,r+add-.018*max(0,1-20*min(t,1-t))))
    return barrel(name,profile,material)


section('Front | breastplate',-1.074,-.274,.008,ivory)
section('Collar | locking band',-.272,-.17,.025,teal)
section('Torso | front seal',-.185,-.134,-.004,gasket)
section('Torso | porcelain fairing',-.14,.414,.006,ivory)
section('Torso | ridge',.407,.455,.007,titanium)
section('Torso | back seal',.446,.5,-.001,gasket)
section('Rump | shell',.49,1.074,.01,ceramic)
power_n=V((0,-1,.09)).normalized()
power=V((0,-1.062,.568))
ell('Bib | breast keel',(0,-.628,.554),(.461,.475,.241),ivory,power=2.5)
disc('Bib | dark well',power,power_n,.158,.086,gasket,b=.021)
disc('Bib | power switch',power+.044*power_n,power_n,.132,.033,teal)
torus('Bib | illuminated rim',power+.058*power_n,power_n,.106,.014,halo)
disc('Bib | push cap',power+.062*power_n,power_n,.083,.022,gasket)
power_spot=power+.077*power_n
u,v,w=basis(power_n)
pipe('Power | ring',[power_spot+.049*(sin(a)*u+cos(a)*v) for a in [.63+(tau-1.26)*k/26 for k in range(27)]],.009,halo)
pipe('Power | stem',[power_spot+v*.013,power_spot+v*.065],.009,halo)
back=V((0,.783,1.788))
ns=V((0,.17,1)).normalized()
panel('Spine | gasket',back,ns,(.82,.666),.117,.124,gasket,'body',bevel=.032)
panel('Spine | housing',back+ns*.061,ns,(.775,.622),.115,.096,ivory,'body',bevel=.032)
u,v,_=basis(ns)
for i in range(-1,2):
    panel('Spine | cooling fin',back+ns*.111+v*i*.103,ns,(.446,.053),.017,.014,teal if i==0 else gasket,'body')
for s in (-1,1):
    z=V((s*.94,0,.32)).normalized()
    p=trunk+V((s*.766,.113,.249))
    panel('Flank | intake',p,z,(.36,.20),.049,.065,teal,'body',bevel=.014)
    for i in range(3):
        panel('Flank | louvre',p+z*.037+Y*(i-1)*.085,z,(.044,.115),.013,.019,black,'body',deg(-s*20))
    p=V((s*.385,1.375,1.273))
    normal_rear=V((s*.445,.88,.22)).normalized()
    panel('Rear | signal well',p,normal_rear,(.351,.142),.056,.139,gasket,'body',bevel=.019)
    panel('Rear | taillight',p+normal_rear*.069,normal_rear,(.265,.068),.03,.026,cheek,'body')
disc('Tail | mounting cup',(0,1.554,1.04),Y,.153,.073,gasket)
torus('Tail | seal',(0,1.593,1.04),Y,.103,.026,teal)
tail=[]
for i in range(73):
    t=i/72
    a=2.47*pi*t
    r=.196*(1-.695*t)
    tail.append(V((r*sin(a),1.556+.21*(1-(1-t)**6)+.084*t,1.236-r*cos(a))))
pipe('Tail | spiral conduit',tail,[.052-.024*i/72 for i in range(73)],pink,'tail',20)
ell('Tail | rounded tip',tail[-1],(.029,.029,.029),lightpink,'tail')

# Four independent hip-knee-ankle chains. Split, broad toes sit on their soles.
group='05'
for key,p in hips.items():
    upper,lower,foot=('upper.'+key,'lower.'+key,'hoof.'+key)
    s=1 if key[1]=='L' else -1
    axis=X*s
    knee=p-Z*.344
    ankle=p-Z*.636
    ell('Hip joint '+key,p,(.236,.235,.242),gasket,upper)
    ell('Thigh fairing '+key,p-Z*.124,(.254,.263,.308),ivory,upper,power=2.45)
    hub=p+axis*.218
    disc('Hip | bearing '+key,hub,axis,.187,.081,titanium,upper)
    disc('Hip | cap '+key,hub+axis*.046,axis,.152,.065,teal,upper,.018)
    torus('Hip | ring '+key,hub+axis*.076,axis,.116,.012,halo,upper)
    disc('Hip | center '+key,hub+axis*.080,axis,.083,.021,ceramic,upper)
    ell('Knee | gaiter '+key,knee,(.182,.182,.161),gasket,lower)
    spindle('Shin '+key,knee,[(-.255,.17,.18),(-.23,.186,.194),(-.164,.19,.198),
          (-.108,.199,.201),(-.073,.178,.181)],teal,lower)
    spindle('Boot '+key,ankle,[(-.091,.204,.215),(-.062,.231,.234),(.036,.218,.224),
            (.131,.205,.217),(.157,.191,.20)],ivory,foot)
    spindle('Hoof | sole '+key,ankle,[(-.182,.183,.206),(-.171,.206,.231),
             (-.143,.228,.263),(-.089,.226,.252),(-.074,.211,.246)],gasket,foot)
    for split_toe in (-1,1):
        ell('Hoof | toe '+key,ankle+V((split_toe*.102,-.135,-.095)),(.097,.157,.074),lightpink,foot,2.8)
    pipe('Boot | trim '+key,[ankle+V((.225*oval(tau*i/52,2.55)[0],.232*oval(tau*i/52,2.55)[1],-.022)) for i in range(53)],.012,teal,foot)

# Small fold-out terminal. Hidden in every other clip.
group='06'
before=set(bpy.data.objects)
panel('Keyboard',(0,-1.516,.234),Z,(1.09,.485),.062,.057,titanium,'body',bevel=.011)
panel('Monitor',(0,-1.726,.446),F,(1.08,.48),.06,.075,gasket,'body',bevel=.014)
panel('Monitor | shell',(0,-1.726,.446),F,(1.027,.43),.048,.088,titanium,'body',bevel=.008)
panel('Monitor | pulse',(0,-1.774,.446),F,(.35,.061),.024,.012,halo,'body')
terminal=list(set(bpy.data.objects)-before)

# Studio lighting and ortho camera.
def light(name,xyz,energy,size,tint):
    d=bpy.data.lights.new(name,'AREA')
    d.energy,d.size,d.color=energy,size,rgb(tint)[:3]
    o=bpy.data.objects.new(name,d)
    sc.collection.objects.link(o)
    o.location=xyz
    o.rotation_euler=(V((0,0,1))-o.location).to_track_quat('-Z','Y').to_euler()


light('Silk',(-3.3,-4.3,5.7),440,4.5,'FFF2EB')
light('Cool fill',(4.8,-2.6,3.0),245,4.0,'D4EAFF')
light('Edge',(.8,3,4.2),525,3.1,'B9EBFF')
light('Bounce',(0,-4.5,.5),52,3.0,'FFD6E4')
sc.world=bpy.data.worlds.new('Daylight')
sc.world.use_nodes=True
bg=sc.world.node_tree.nodes.get('Background')
bg.inputs[0].default_value=rgb('E1E6FF')
bg.inputs[1].default_value=.39
camera=bpy.data.objects.new('Portrait',bpy.data.cameras.new('Telecentric'))
sc.collection.objects.link(camera)
sc.camera=camera
camera.data.type='ORTHO'
camera.data.ortho_scale=4.20
sc.render.engine='CYCLES'
sc.cycles.samples=args.samples
sc.cycles.max_bounces=2
sc.cycles.diffuse_bounces=1
sc.cycles.glossy_bounces=1
sc.cycles.use_denoising=True
sc.cycles.device='CPU'
sc.render.use_persistent_data=True
sc.render.film_transparent=True
sc.render.resolution_percentage=100
sc.render.resolution_x=sc.render.resolution_y=args.res
sc.render.image_settings.file_format='PNG'
sc.render.image_settings.color_mode='RGBA'
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'


def set_camera(az,el=14):
    target=V((0,-.05,1.12))
    a,e=deg(az),deg(el)
    camera.location=target+9*V((sin(a)*cos(e),-cos(a)*cos(e),sin(e)))
    camera.rotation_euler=(target-camera.location).to_track_quat('-Z','Y').to_euler()
    bpy.context.view_layer.update()


def render(path):
    if args.resume and path.is_file():
        return
    if sys.platform=='win32' and args.mode in ('frames','turntable'):
        import ctypes
        power=(ctypes.c_ubyte*12)()
        marker=out.parent/(args.meta_key+'.waiting-for-power')
        while ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(power)):
            if power[0] != 0 or power[2]>18:
                marker.unlink(missing_ok=True)
                break
            if not marker.exists():
                marker.write_text('Waiting for AC power')
            import time
            time.sleep(20)
    path.parent.mkdir(exist_ok=True,parents=True)
    sc.render.filepath=str(path)
    bpy.ops.render.render(write_still=True)


for eye in eyes.values():
    for mode,obj in eye.items():
        obj.hide_render=obj.hide_viewport=mode!='open'
for obj in terminal:
    obj.hide_render=obj.hide_viewport=True



ANIMS = {
    'idle': (36,30), 'listen': (24,24), 'think': (24,24), 'happy': (28,24),
    'roll': (32,24), 'lie': (16,24), 'sleep': (32,24), 'wake': (24,24),
    'error': (24,24), 'walk': (20,30), 'pace': (32,24), 'work': (24,24),
    'mem': (24,24), 'search': (24,24), 'policy': (24,24), 'charge': (24,24),
    'run': (20,30),
}
pose=rig.pose.bones
def smooth(x):
    x=max(0,min(1,x))
    return x*x*(3-2*x)


def joint_transform(name):
    b=pose[name]
    return b.matrix @ b.bone.matrix_local.inverted()


def move_joint(name,pitch=0,yaw=0,roll=0):
    # Vertical bone local axes: X, Z, -Y in model space.
    pose[name].rotation_euler=(pitch,yaw,-roll)


def gait(name,key,t):
    # Foot travels at constant ground speed in stance. In flight a smooth
    # recovery arc returns it to the next strike, matching velocity at contact.
    front=key[0]=='F'
    left=key[1]=='L'
    if name=='run':
        # Transverse gallop: trailing hind, leading hind, trailing fore, leading fore.
        phase=(t-{'HL':0.,'HR':.115,'FL':.435,'FR':.55}[key])%1
        contact,stride,lift=.365,.503,.241 if front else .205
    else:
        phase=(t-{'HL':0.,'FL':.245,'HR':.5,'FR':.745}[key])%1
        contact,stride,lift=.61,.32,.117
    if phase<contact:
        return (phase/contact-.5)*stride,0.,0.
    u=(phase-contact)/(1-contact)
    a=sin(pi*u)
    sweep=(.5-u+sin(tau*u)/(tau*contact))*stride
    return sweep,lift*a*a,deg(23 if front else 17)*sin(tau*u)*a


def pose_at(name,t):
    wave=sin(tau*t)
    double=sin(2*tau*t)
    hop=sin(pi*t)**2
    bob=.012*wave
    pitch=deg(.6*wave)
    yaw=roll=0.
    nod=deg(.8*wave)
    turn=tilt=0.
    fold=0.
    tuck=0.
    expression='open'
    lids=1.
    blink=abs(t-.74)
    if name=='idle':
        lids=.085+.915*smooth((blink-.012)/.067)
        turn=deg(1.3*wave)
    elif name=='run':
        bob=.037-.068*cos(2*tau*(t-.205))
        pitch=deg(-6*cos(tau*(t-.065)))
        nod=-pitch*.63-deg(2)
        roll=deg(1.6*double)
    elif name in ('pace','walk'):
        bob=.019*double
        roll=deg(2.4*wave)
        nod=deg(2.2*double)
        if name=='pace':
            # 自然行为：躯干不原地扭 yaw（避免四脚钉地转腰），改为四腿原地踏步 + 头部好奇左右张望
            yaw=0.
            turn=deg(9*sin(tau*t+.5))
    elif name=='listen':
        nod=deg(-5+wave)
        tilt=deg(8+1.5*wave)
        fold=-11
        lids=1.13
    elif name=='happy':
        bob=.315*hop-.043*sin(2*pi*t)**2
        pitch=-deg(3*hop)
        nod=-deg(4*hop)
        fold=-12*hop
        expression='joy'
    elif name=='roll':
        roll=tau*smooth((t-.08)/.84)
        bob=.14*(1-cos(roll))+.038*sin(roll)**2
        expression='joy' if .2<t<.85 else 'open'
        tuck=.55*sin(roll*.5)**2
    elif name in ('sleep','lie','wake','charge'):
        tuck=smooth(t*1.15) if name=='lie' else 1-smooth(t*1.65) if name=='wake' else 1
        bob=-.288*tuck+.013*wave
        nod=deg(3*tuck)
        tilt=deg(6*tuck)
        fold=7*tuck
        if name=='wake':
            turn=deg(9*sin(6*pi*t)*hop)
        expression='closed' if tuck>.58 else 'joy' if name=='wake' else 'open'
    elif name=='work':
        nod=deg(5+1.7*double)
        turn=deg(3*wave)
        lids=.74
    elif name=='search':
        turn=deg(23*wave)
        nod=deg(2+3*double)
    elif name=='think':
        tilt=deg(-7+1.5*wave)
        turn=deg(6+1.5*wave)
        lids=.46
    elif name=='mem':
        nod=deg(-4+2*wave)
        tilt=deg(-5*wave)
        expression='joy'
    elif name=='policy':
        nod=deg(4*double)
        lids=.7
    elif name=='error':
        turn=deg(14*double*hop)
        fold=12*hop
        lids=.3
    pose['body'].location=(0,bob-.074,0)
    move_joint('body',pitch,yaw,roll)
    move_joint('head',nod,turn,tilt)
    pose['muzzle'].location=(0,.007*double,.01*(1+double))
    for tag,s in [('L',1),('R',-1)]:
        flap=sin(tau*t-.9+s*.13)
        if name=='run':
            flap=3.8*sin(2*tau*t-1.27+s*.27)
        move_joint('ear.'+tag,deg(-1.6*flap),deg(s*1.3*flap),deg(s*(fold+2.3*flap)))
    move_joint('tail',deg(4*wave),deg((19 if name=='run' else 11)*sin(tau*t-.68)),deg(10*double))
    bpy.context.view_layer.update()
    if name in ('run','walk','pace'):
        # Limit lift during support so the stance leg can reach the ground
        # without hyperextension. Airborne legs do not pull the trunk down.
        top=joint_transform('body')
        cap=0.
        for key,p in hips.items():
            travel,lift,_=gait(name,key,t)
            if lift<.008:
                hip_world=top@p
                reach=sqrt(max(.01, .635**2-(p.y+travel-hip_world.y)**2))
                cap=min(cap, .182+lift+reach-hip_world.z)
        pose['body'].location.y += cap
        bpy.context.view_layer.update()
    body_inv=joint_transform('body').inverted()
    for key,hip in hips.items():
        sign=1 if key[0]=='F' else -1
        fwd,z,angle=gait(name,key,t) if name in ('run','walk','pace') else (0,0,0)
        if name=='happy':
            z=bob+.06*hop
            fwd=-sign*.11*hop
        if name=='work' and sign>0:
            tap=(1+double*(1 if key[1]=='R' else -1))*.5
            fwd=-.319
            z=.165+.085*tap
        if name=='roll':
            target=hip+V((0,-.20*sign*tuck,-.562+.113*tuck))
        else:
            # Transform foot placement to the moving pelvis. Cancel yaw for
            # in-place steps while solving fore/aft swing and stance height.
            target=body_inv @ V((hip.x,hip.y+fwd-.33*tuck*sign,.182+z))
        dy=target.y-hip.y
        dz=hip.z-target.z
        a,b=.344,.292
        dist=max(abs(a-b)+.0005,min(a+b-.0005,math.hypot(dy,dz)))
        # Opposing elbows and hocks fold toward the belly.
        alpha=atan2(dy,dz)+sign*acos((a*a+dist*dist-b*b)/(2*a*dist))
        beta=-sign*acos((dist*dist-a*a-b*b)/(2*a*b))
        move_joint('upper.'+key,alpha)
        move_joint('lower.'+key,beta)
        move_joint('hoof.'+key,angle-alpha-beta-pitch)
    for eye in eyes.values():
        for mode,obj in eye.items():
            show=mode==expression
            obj.hide_render=obj.hide_viewport=not show
            obj.scale=(1,1,lids) if mode=='open' else (1,1,1)
    for obj in terminal:
        obj.hide_render=obj.hide_viewport=name!='work'
    bpy.context.view_layer.update()


def projected():
    h=joint_transform('head')
    b=joint_transform('body')
    def project(pt):
        v=world_to_camera_view(sc,camera,pt)
        return [round(v.x*args.res,3),round((1-v.y)*args.res,3)]
    view=camera.matrix_world.to_3x3()@Z
    return dict(foreheadQuad=[project(h@q) for q in corners],
                foreheadVis=bool((h.to_3x3()@normal).dot(view)>.17),
                powerSpotPx=project(b@power_spot))


if args.mode=='views':
    for az in (29,0,90,152,180):
        pose_at('idle',.02)
        set_camera(az)
        render(out/f'{args.tag}-{az}.png')
elif args.mode=='still':
    pose_at('idle' if args.pose=='rest' else args.pose,args.phase)
    set_camera(args.az)
    render(out/f'{args.tag}.png')
elif args.mode=='proof':
    for name,az,t in [('rest',12,0),('run',90,.08),('run',90,.36),('run',47,.60),('run',175,.15),
                      ('listen',22,.20),('sleep',12,.12),('work',13,.21),('pace',24,.12),('happy',24,.5),
                      ('roll',10,.50)]:
        pose_at(name,t)
        set_camera(az)
        render(out/f'{args.tag}-{name}{round(t*100)}.png')

elif args.mode in ('frames','turntable'):
    turning=args.mode=='turntable'
    # 13 angles anchored at front 10 so exact target angles -14 / 10 / 34 are rendered 1:1 frames
    angles=[-14+4*i for i in range(13)] if turning else [args.az]
    meta=dict(res=args.res,skin=args.skin,ear='fold',model='quadruped',scale=camera.data.ortho_scale,
              az=angles if turning else args.az,turntable=turning,anims={},frame_points={})
    target=out/('meta.json' if turning else f'meta_fragment_{args.meta_key or "main"}.json')
    # 4 walk-cycle stepping phases: during turning legs visibly step instead of frozen-idle statue spin
    names=['pose0','pose1','pose2','pose3'] if turning else (args.anims.split(',') if args.anims else list(ANIMS))
    for name in names:
        count,fps=(len(angles),24) if turning else ANIMS[name]
        points=[]
        for i in range(count):
            set_camera(angles[i] if turning else args.az)
            if turning:
                pose_at('walk', int(name[-1]) * 0.25)
            else:
                pose_at(name,i/count)
            render(out/name/f'{i:03d}.png')
            points.append(projected())
        meta['anims'][name]=dict(frames=count,fps=fps)
        meta['frame_points'][name]=points
        tmp=target.with_suffix('.tmp')
        tmp.write_text(json.dumps(meta,indent=1),encoding='utf-8')
        tmp.replace(target)
        print(f'Completed {name}: {count}',flush=True)

elif args.mode=='studio':
    # Bake every clip onto the rig. Named timeline markers make the native
    # file directly playable and leave mesh parts individually editable.
    sc.render.fps=24
    sc.frame_start=1
    cursor=1
    visibility=terminal+[o for parts in eyes.values() for o in parts.values()]
    clips={}
    for name,(count,fps) in ANIMS.items():
        sc.timeline_markers.new(name,frame=cursor)
        duration=round(count*24/fps)
        clips[name]=[cursor,cursor+duration-1]
        for i in range(duration):
            pose_at(name,i/duration)
            for b in pose:
                b.keyframe_insert('rotation_euler',frame=cursor,group=b.name)
                if b.name in ('body','muzzle'):
                    b.keyframe_insert('location',frame=cursor,group=b.name)
            for obj in visibility:
                obj.keyframe_insert('hide_render',frame=cursor)
                obj.keyframe_insert('hide_viewport',frame=cursor)
                if obj in [eye['open'] for eye in eyes.values()]:
                    obj.keyframe_insert('scale',frame=cursor)
            cursor+=1
    sc.frame_end=cursor-1
    sc.frame_set(1)
    set_camera(32)
    sc.render.resolution_x=sc.render.resolution_y=1024
    sc.cycles.samples=32
    rig.animation_data.action.name='PIG | 17 motions'
    for area in bpy.context.screen.areas:
        if area.type=='VIEW_3D':
            area.spaces.active.region_3d.view_perspective='CAMERA'
            area.spaces.active.overlay.show_overlays=False
            area.spaces.active.shading.color_type='MATERIAL'
            area.spaces.active.shading.light='STUDIO'
    (out/'clips.json').write_text(json.dumps(clips,indent=2))
    bpy.ops.wm.save_as_mainfile(filepath=str(out/'PIG-Quadruped.blend'),compress=True)
    print('Saved',len(rig.data.bones),'bones',len(bpy.data.meshes),'meshes',clips,flush=True)
else:
    raise ValueError(args.mode)
