"""Extract ONLY the pig from zhujianglin meme -> front-facing abstracted Logo candidates."""
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from io import BytesIO
from pathlib import Path
from PIL import Image

from bohr_image import generate_image

ROOT = Path(r'D:\Work\PIG')
OUT = ROOT / 'design/assets/pig-logo-front'
OUT.mkdir(parents=True, exist_ok=True)
MEME = ROOT / 'design/references/ref-meme-zhujianglin.png'


def data_uri(p: Path) -> str:
    im = Image.open(p).convert('RGBA')
    b = BytesIO()
    im.save(b, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(b.getvalue()).decode('ascii')


COMMON = (
    '只参考这只小猪的外形特征：圆胖软萌的猪脸、粉色椭圆猪鼻子（两个椭圆鼻孔）、两颗小黑豆圆眼、两只小巧粉耳朵。'
    '把它改画成**正脸完全对称的正面视角**，并**抽象化为一个极简现代的软件 Logo 图标**：'
    '主体是饱满圆润对称的正面小猪头（脸廓圆胖柔和、下颌弧线干净），猪鼻居中偏下、黑豆眼左右对称、两只小圆耳对称在上方两侧。'
    '**绝对不要身体四肢、不要天使光环、不要幕布、不要星星、不要云朵、不要任何文字或字母。**'
    '主体居中、占画面约 78%，四周留白均匀，纯白色背景（#FFFFFF），边缘干净无阴影投射到背景上。'
)

JOBS = [
    ('L1-flat-color', '采用纯粹扁平几何色块风格（flat vector logo），完全无渐变无阴影，只用 4 种柔和色块：奶油粉橘猪脸底色（#F6C6B4）、稍深粉色椭圆鼻子与浅粉内耳（#EE8E98）、深紫黑圆眼和鼻孔（#33244A），无描边线，造型极度简洁抽象、几何圆润，像顶级互联网品牌吉祥物图标。'),
    ('L2-soft-3d-logo', '采用高品质现代萌系 3D 软胶质感 Logo 图标（如泡泡玛特/成熟 IP 图标质感，但造型仍是简洁抽象的正面圆猪头符号），柔和奶油粉橘肤色、软萌粉嫩猪鼻、圆润亮面小黑豆眼带一点微高光、粉嫩耳朵，柔和棚拍光影但边缘干净，整体仍是极简对称图标，不要复杂纹理。'),
    ('L3-line-badge', '采用现代极简线性徽章 Logo 风格：干净粗圆润深紫色轮廓线（#4B2E83，线宽均匀圆润圆角）勾勒正面对称小猪头外轮廓、耳朵、椭圆猪鼻子与鼻孔，眼睛用实心深紫圆点，猪鼻填充柔和粉色（#F39AA4）或留白，扁平干净矢量感，极具辨识度，纯白底。'),
]


def run(name, style):
    raw = OUT / f'{name}-raw'
    out_png = OUT / f'{name}.png'
    generate_image('Doubao-Seedream-5.5', style + COMMON, str(raw), size='1024x1024', image_refs=[data_uri(MEME)])
    Image.open(raw).convert('RGBA').save(out_png, format='PNG')
    raw.unlink(missing_ok=True)
    return name


if __name__ == '__main__':
    with ThreadPoolExecutor(max_workers=3) as ex:
        for f in as_completed([ex.submit(run, n, s) for n, s in JOBS]):
            try:
                print('DONE', f.result(), flush=True)
            except Exception as e:
                print('ERR', repr(e), flush=True)
