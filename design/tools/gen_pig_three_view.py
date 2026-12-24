"""Generate standard orthographic 3-view turnaround (front / side / back) of the meme pig."""
import base64
from io import BytesIO
from pathlib import Path
from PIL import Image

from bohr_image import generate_image

ROOT = Path(r'D:\Work\PIG')
OUT = ROOT / 'design/assets/pig-logo-front'
MEME = ROOT / 'design/references/ref-meme-zhujianglin.png'
L2 = OUT / 'L2-soft-3d-logo.png'


def data_uri(p: Path) -> str:
    im = Image.open(p).convert('RGBA')
    b = BytesIO()
    im.save(b, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(b.getvalue()).decode('ascii')


PROMPT = (
    '参考这两张图里的小猪特征（奶油粉橘色圆胖身体、粉色椭圆猪鼻子、小黑豆圆眼、小巧垂圆耳朵、粉色内耳），'
    '设计这只**完整全身小猪**的专业角色三视图设定图（orthographic character turnaround sheet）。'
    '角色设定：圆胖Q版小肥猪，头身一体偏圆豆形/椭圆球形身材，四条短粗圆润的小柱子腿，粉色卷尾巴，'
    '正面是两只对称小黑豆眼 + 粉色椭圆大猪鼻子（两个鼻孔）+ 上方两侧两只对称圆耳朵，材质为柔和哑光软胶质感（像高品质搪胶公仔）。'
    '**严格三视图排版要求**：一张图从左到右并排画三只猪，依次为：'
    '【左：正前视图 front view，完全正对镜头左右对称】【中：正侧面视图 side profile view，猪头朝左，能看到侧面单只眼睛、侧鼻凸出轮廓、单只垂耳、侧面圆肚和卷尾巴轮廓】【右：正后视图 back view，从背后看，看到圆润后脑勺和圆胖屁股、屁股上方/中间的粉色小卷尾巴、后脑上方两只耳朵背面、四条腿后侧，绝对看不到眼睛和鼻子】。'
    '三只猪大小完全一致、身体厚度一致、脚踩在同一水平直线上、间距均匀相等，正交视角无透视变形。'
    '纯白色背景（#FFFFFF），不要任何文字、字母、标注线、尺寸线、网格线、底座、光环或道具，不要投射深色背景阴影（最多脚底一点点极淡接触阴影）。'
)

if __name__ == '__main__':
    raw = OUT / 'three-view-sheet-raw'
    generate_image('Doubao-Seedream-5.5', PROMPT, str(raw), size='1536x1024', image_refs=[data_uri(MEME), data_uri(L2)])
    im = Image.open(raw).convert('RGBA')
    im.save(OUT / 'three-view-sheet.png', format='PNG')
    raw.unlink(missing_ok=True)
    print('saved three-view-sheet.png', im.size)
