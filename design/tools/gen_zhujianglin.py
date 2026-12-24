"""Generate 'Pig Descends (zhu jiang lin)' meme-inspired PIG Logo/icon candidates via Bohr Seedream 5.5."""
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from io import BytesIO
from pathlib import Path
from PIL import Image

from bohr_image import generate_image

ROOT = Path(r'D:\Work\PIG')
OUT_DIR = ROOT / 'design/assets/ai-gen/logo-zhujianglin'
OUT_DIR.mkdir(parents=True, exist_ok=True)
MEME = ROOT / 'design/references/ref-meme-zhujianglin.png'
MECHA = ROOT / 'design/assets/pig-sprites/mecha_front.png'


def to_data_uri(p: Path) -> str:
    im = Image.open(p).convert('RGBA')
    buf = BytesIO()
    im.save(buf, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')


STYLE_ICON = (
    '现代高品质 App 图标 / 品牌 Logo 插画，干净利落的矢量感色块结合柔和细腻光影，'
    '造型极度圆润可爱、轮廓清晰，缩小到 32 像素依然一眼能认出主体；'
    '主体居中、构图饱满对称、四周留白均匀，不要任何英文字母、不要多余文字水印。'
)

JOBS = [
    {
        'name': 'zjl-A-white-halo',
        'refs': [MEME],
        'prompt': (
            '参考这张经典“猪降临”表情包的构图与神韵：头顶淡金色天使圆环光环，身体两侧深紫色舞台幕布向左右拉开呈 V 字形，'
            '幕布上有四芒星十字闪光装饰。请把它升级设计成一枚精致的圆角方形 App 图标 Logo：'
            '主体是一只**奶白色/纯白色**的圆润肥嘟嘟小猪（侧微俯视角度，圆豆形身体，小巧粉色猪鼻子，黑豆小圆眼，小短腿，神态呆萌圣洁又有点得意），'
            '头顶明亮的奶黄色天使光环；背后深靛紫到柔紫罗兰渐变（#3B2A6E 到 #7C5CFF）的 V 形拉开幕布，'
            '四角点缀干净的奶白色四芒星闪光，底部有柔和的白色云朵/光束托举感（简洁抽象即可）。'
            '**画面中绝对不要出现任何文字、汉字或字母。**' + STYLE_ICON
        ),
    },
    {
        'name': 'zjl-B-pink-icon',
        'refs': [MEME],
        'prompt': (
            '忠实致敬并精修这张经典“猪降临”表情包，做成一枚精致的圆角方形 App 图标：'
            '保留原图那只超萌的奶油粉橘粉色肥嘟嘟小猪（侧微俯视圆豆形身体、小短腿、粉色椭圆猪鼻子、两颗小黑豆圆眼、头顶上方悬浮黄色天使光环），'
            '身体两侧是深紫色（#3B2A6E / #4A3585）舞台幕布向左右拉开呈 V 字形，四角有奶白色十字四芒星闪光，'
            '白色/浅奶油色干净底衬。造型线条更干净、光影更细腻高级，像成熟的品牌吉祥物图标。'
            '**画面中绝对不要出现任何文字、汉字或字母，去掉底部的字。**' + STYLE_ICON
        ),
    },
    {
        'name': 'zjl-C-mecha-halo',
        'refs': [MEME, MECHA],
        'prompt': (
            '结合两张参考图：第一张是经典“猪降临”表情包（头顶天使光环 + 两侧深紫幕布拉开 + 十字四芒星闪光），'
            '第二张是机械猪球角色（圆胖白色机甲小猪，粉色大耳朵、戴粉色耳麦、深蓝色发光面罩和蓝色发光圆眼睛、粉色猪鼻子）。'
            '请把这只**机械猪球**放进“猪降临”的登场构图里：机械猪球圆胖身体悬浮居中，头顶一枚发光的奶金色天使光环，'
            '两侧深紫色（#3B2A6E / #6C4FE0）幕布向左右拉开呈 V 字形，配白色与浅蓝紫色四芒星闪光，'
            '做成一枚精致的圆角方形 App 图标，软萌科技感与神圣降临梗结合。'
            '**画面中绝对不要出现任何文字、汉字或字母。**' + STYLE_ICON
        ),
    },
    {
        'name': 'zjl-D-sticker-text',
        'refs': [MEME],
        'prompt': (
            '把这张“猪降临”表情包重绘成一张超高清、干净精致的正版贴纸插画（纯白背景，方便抠图）：'
            '完整保留原梗神韵——奶油粉色圆润肥猪侧微俯视、粉猪鼻、小黑豆眼、呆萌表情，头顶鲜亮的淡黄色天使光环；'
            '左右两侧深紫色舞台幕布向两边拉开呈 V 字形，四角点缀深紫/金黄色十字四芒星闪光；'
            '画面正下方居中用圆润可爱的深紫色手写体中文写上**“猪降临…”**四个字（猪、降、临三个字必须书写准确清晰，后面跟三个小圆点省略号）。'
            '线条干净流畅，色彩柔和高级，纯白背景（#FFFFFF），不要多余阴影边框。'
        ),
    },
]


def run_job(j):
    refs = [to_data_uri(p) for p in j['refs']]
    raw = OUT_DIR / (j['name'] + '-raw')
    out_png = OUT_DIR / (j['name'] + '.png')
    res = generate_image('Doubao-Seedream-5.5', j['prompt'], str(raw), size='1024x1024', image_refs=refs)
    im = Image.open(raw).convert('RGBA')
    im.save(out_png, format='PNG')
    raw.unlink(missing_ok=True)
    return j['name'], res, im.size


if __name__ == '__main__':
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = [ex.submit(run_job, j) for j in JOBS]
        for f in as_completed(futs):
            try:
                print('DONE', f.result(), flush=True)
            except Exception as e:
                print('ERR', repr(e), flush=True)
