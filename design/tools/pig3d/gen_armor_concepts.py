"""生成「圆滚滚小猪 + 现成盔甲风格」的装甲概念图（用昨天的干净 3D 猪渲染做参考图）。

用法：python design/tools/pig3d/gen_armor_concepts.py [输出目录]
"""
import base64
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bohr_image import generate_image  # noqa: E402

REF = Path(r'D:\Work\PIG\tmp\pig_ref_clean.png')
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(r'D:\Work\PIG\design\assets\pig3d\concepts')
MODEL = 'Doubao-Seedream-5.5'

COMMON = ('3D 渲染，黏土手办质感，柔和摄影棚光，纯白背景，全身，正面 3/4 视角，'
          '角色保持圆滚滚的粉色小猪体型：四条短腿、粉色大猪鼻子、黑亮圆眼睛，装甲必须像真正穿戴在身上的盔甲，'
          '有明显的厚度、倒角、层叠结构、接缝和螺栓，绝不能是贴在皮肤上的薄片。')

CONCEPTS = {
    'A_mecha_white_purple': (
        '一只圆滚滚的粉色小猪角色，全身穿着厚实有立体感的未来机甲装甲：头戴白色机甲头盔（带深色护目镜带，露出粉色猪鼻子和黑亮眼睛），'
        '颈部有护颈环，双肩是三层叠甲的白色肩甲，胸前是带发光能量核心的白色胸甲，背部有带散热槽的背甲，'
        '四条短腿各穿带紫色包边的白色机甲护腿靴，珍珠白陶瓷装甲配紫色金属镶边，' + COMMON),
    'B_knight_plate': (
        '一只圆滚滚的粉色小猪角色，穿着中世纪骑士板甲：钢制头盔带护面甲和红色羽饰，层叠的钢制肩甲，'
        '胸甲上有金色纹章，腰间系皮带，背甲，四条短腿穿钢制护腿靴，金属拉丝质感带高光，金色镶边，' + COMMON),
    'C_night_heavy': (
        '一只圆滚滚的粉色小猪角色，穿着暗紫色重型机甲装甲：暗紫色金属装甲板带粉色发光能量线条，'
        '头盔带发光护目镜，厚重肩甲，胸甲中央有发光核心，背部有推进器，四条短腿穿重型机甲靴，' + COMMON),
    'D_light_scifi': (
        '一只圆滚滚的粉色小猪角色，穿着轻量科幻战斗装甲：白色与青色配色的流线型装甲，'
        '头盔只护住头顶和后脑（露出整张脸），肩部有小型弧形肩甲，胸前有护胸板和发光核心，背部有小背包，'
        '四条短腿穿轻便护腿，' + COMMON),
}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    ref_uri = 'data:image/png;base64,' + base64.b64encode(REF.read_bytes()).decode('ascii')

    def run(item):
        key, prompt = item
        try:
            return key, generate_image(MODEL, prompt, str(OUT / f'{key}.png'), '1024x1024', image_refs=[ref_uri])
        except Exception as e:
            return key, f'FAILED: {str(e)[:300]}'

    with ThreadPoolExecutor(max_workers=4) as ex:
        for key, msg in ex.map(run, CONCEPTS.items()):
            print(key, '->', msg, flush=True)


if __name__ == '__main__':
    main()
